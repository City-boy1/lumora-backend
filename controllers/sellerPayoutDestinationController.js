const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const Product = require("../models/product");
const SubOrder = require("../models/subOrder");
const { encrypt, decrypt } = require("../services/payoutDestinationCrypto");
const { logAudit } = require("../utils/audit");
const { listPayoutProviders, createTransferRecipient, createSellerSubaccount, resolveBankAccount } = require("../services/paymentService");
const { PAYOUT_MODES, getPayoutMode } = require("../services/payoutMode");

const clean = (value, max = 100) => typeof value === "string" ? value.trim().slice(0, max) : "";
const PAYOUT_EDIT_LOCK_MS = 7 * 24 * 60 * 60 * 1000;
const GHANA_MOBILE_NETWORKS = [
  { name: "MTN", label: "MTN Mobile Money" },
  { name: "Telecel", label: "Telecel Cash" },
  { name: "AT", label: "AT Money" },
];
const getNextEditableAt = (doc) => {
  const lastUpdated = doc.updatedBySellerAt || doc.updatedAt;
  return lastUpdated ? new Date(new Date(lastUpdated).getTime() + PAYOUT_EDIT_LOCK_MS) : null;
};

const mask = (doc) => ({
  method: doc.method,
  providerName: doc.providerName,
  providerCode: doc.providerCode || "",
  accountLast4: doc.accountLast4,
  enteredAccountName: doc.accountNameEncrypted ? decrypt(doc.accountNameEncrypted) : "",
  status: doc.status,
  sellerConfirmedAt: doc.sellerConfirmedAt || null,
  sellerConfirmationVersion: doc.sellerConfirmationVersion || "",
  updatedAt: doc.updatedAt,
  nextEditableAt: getNextEditableAt(doc),
  canEdit: !getNextEditableAt(doc) || getNextEditableAt(doc).getTime() <= Date.now(),
});

exports.getMyPayoutProviders = async (req, res) => {
  const method = clean(req.query?.method, 20);
  if (!["bank", "mobile_money"].includes(method)) return res.status(400).json({ message: "Choose bank or Mobile Money." });
  const providers = await listPayoutProviders({ method });
  if (method === "bank") return res.json({ providers: providers.map(({ name, code }) => ({ name, label: name, code })) });
  const canonical = [
    { name: "MTN", label: "MTN Mobile Money", match: /mtn|scancom/i },
    { name: "Telecel", label: "Telecel Cash", match: /telecel|vodafone/i },
    { name: "AT", label: "AT Money", match: /airtel.?tigo|airteltigo|at money/i },
  ];
  const choices = canonical.map((network) => {
    const match = providers.find((provider) => network.match.test(provider.name));
    return match ? { name: network.name, label: network.label, code: match.code } : null;
  }).filter(Boolean);
  res.json({ providers: choices });
};

exports.getMyPayoutDestination = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNameEncrypted -accountNumberEncrypted").lean();
  res.json({ destination: destination ? mask(destination) : null });
};

exports.saveMyPayoutDestination = async (req, res) => {
  const method = clean(req.body?.method, 20);
  const providerName = clean(req.body?.providerName, 100);
  const providerCode = clean(req.body?.providerCode, 30);
  let accountName = clean(req.body?.accountName, 100);
  let accountNumber = clean(req.body?.accountNumber, 30).replace(/[ ()-]/g, "");

  if (req.body?.confirmResponsibility !== true) {
    return res.status(400).json({ message: "Please confirm that your payout details are correct and that you are responsible for any errors." });
  }
  if (!["bank", "mobile_money"].includes(method)) return res.status(400).json({ message: "Choose bank or Mobile Money." });
  if (providerName.length < 2) return res.status(400).json({ message: "Choose your bank or Mobile Money network." });
  if (!providerCode) return res.status(400).json({ message: "Choose a payout provider from the list." });
  const providers = await listPayoutProviders({ method });
  const selectedProvider = method === "mobile_money"
    ? providers.find((provider) => provider.code === providerCode && (
        (providerName === "MTN" && /mtn|scancom/i.test(provider.name)) ||
        (providerName === "Telecel" && /telecel|vodafone/i.test(provider.name)) ||
        (providerName === "AT" && /airtel.?tigo|airteltigo|at money/i.test(provider.name))
      ))
    : providers.find((provider) => provider.name === providerName && provider.code === providerCode);
  if (!selectedProvider) return res.status(400).json({ message: "Choose a currently supported Ghana bank or Mobile Money provider." });
  if (accountName.length < 2) return res.status(400).json({ message: "Enter the account holder's name." });

  const existing = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNumberEncrypted +accountNameEncrypted +paystackSubaccountCode +paystackSubaccountId");
  if (!accountNumber && existing && existing.method === method && existing.providerName === providerName) {
    accountNumber = decrypt(existing.accountNumberEncrypted);
  }
  if (!accountNumber) return res.status(400).json({ message: "Enter your bank account number or Mobile Money number." });
  if (method === "bank" && !/^\d{6,20}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid bank account number." });
  if (method === "mobile_money" && !/^(?:0\d{9}|\+?233\d{9})$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid Ghana Mobile Money number (e.g. 0241234567 or +233241234567)." });

  const sameExistingDetailsForLock = existing && existing.method === method && existing.providerCode === providerCode &&
    decrypt(existing.accountNumberEncrypted) === accountNumber;
  if (existing && !sameExistingDetailsForLock && ((existing.recipientRegistrationStatus === "created" && existing.paystackRecipientCode) || existing.paystackSubaccountCode)) {
    const nextEditableAt = getNextEditableAt(existing);
    if (nextEditableAt && nextEditableAt.getTime() > Date.now()) {
      return res.status(429).json({
        code: "PAYOUT_DETAILS_EDIT_LOCKED",
        nextEditableAt,
        message: `For security, payout details can only be changed once every 7 days. You can edit them again on ${nextEditableAt.toLocaleString()}.`,
      });
    }
  }

  if (method === "bank") {
    let resolved;
    try { resolved = await resolveBankAccount({ accountNumber, bankCode: providerCode }); }
    catch (error) { return res.status(422).json({ message: "Paystack could not verify this Ghana bank account. Check the bank and account number before saving." }); }
    const normalizeName = (value) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (normalizeName(accountName) !== normalizeName(resolved.accountName)) {
      return res.status(409).json({ code: "BANK_ACCOUNT_NAME_MISMATCH", resolvedAccountName: resolved.accountName, message: "The bank account name returned by Paystack does not match the name you entered. Use the verified account name before saving." });
    }
    accountName = resolved.accountName;
    accountNumber = resolved.accountNumber;
  }

  let recipient = null;
  let recipientError = null;
  try {
    recipient = await createTransferRecipient({
      type: method === "mobile_money" ? "mobile_money" : "ghipss",
      name: accountName,
      accountNumber: method === "mobile_money" ? (accountNumber.startsWith("+233") ? accountNumber.slice(1) : accountNumber.startsWith("0") ? "233" + accountNumber.slice(1) : accountNumber) : accountNumber,
      bankCode: providerCode,
      metadata: { sellerId: String(req.user.id), payoutMethod: method, providerName },
    });
  } catch (error) {
    recipientError = error;
    if (getPayoutMode() === PAYOUT_MODES.REGISTERED_AUTO) {
      return res.status(502).json({ message: "Paystack could not register this payout destination. Registered-auto payouts require a valid Paystack recipient. Your existing payout details have not been changed." });
    }
    console.error("Paystack recipient pre-registration unavailable in Starter mode:", error.message);
  }

  const sameExistingDetails = existing && existing.method === method && existing.providerCode === providerCode &&
    decrypt(existing.accountNumberEncrypted) === accountNumber;
  const savedRecipient = recipient || (sameExistingDetails && existing.paystackRecipientCode
    ? { recipientCode: existing.paystackRecipientCode, recipientId: existing.paystackRecipientId || "" }
    : null);

  let subaccount = null;
  let subaccountRegistrationStatus = method === "mobile_money" ? "unsupported_mobile_money" : "failed";
  if (method === "bank") {
    const sameExistingBank = existing && existing.method === "bank" && existing.providerCode === providerCode &&
      decrypt(existing.accountNumberEncrypted) === accountNumber;
    if (sameExistingBank && existing.paystackSubaccountCode) {
      subaccount = { subaccountCode: existing.paystackSubaccountCode, subaccountId: existing.paystackSubaccountId || "" };
      subaccountRegistrationStatus = "created";
    } else {
      try {
        subaccount = await createSellerSubaccount({
          businessName: providerName + " · " + accountName,
          accountNumber,
          bankCode: providerCode,
          percentageCharge: 15,
          email: req.user.email || "",
          contactName: accountName,
          metadata: { sellerId: String(req.user.id), payoutMethod: method, escrowAttached: false },
        });
        subaccountRegistrationStatus = "created";
      } catch (error) {
        console.error("Paystack seller subaccount registration failed:", error.message);
        subaccountRegistrationStatus = "failed";
      }
    }
  }

  const now = new Date();
  const payload = {
    method,
    providerName,
    providerCode,
    accountNameEncrypted: encrypt(accountName),
    accountNumberEncrypted: encrypt(accountNumber),
    accountLast4: accountNumber.slice(-4),
    status: "confirmed",
    sellerConfirmedAt: now,
    sellerConfirmationVersion: "seller-payout-responsibility-v1",
    updatedBySellerAt: now,
    // Clear obsolete provider-verification state. Payout details are seller-confirmed,
    // not verified through Paystack or manually approved by an admin.
    recipientRegistrationStatus: savedRecipient ? "created" : recipientError ? "failed" : "not_started",
    paystackRecipientCode: savedRecipient?.recipientCode || "",
    paystackRecipientId: savedRecipient?.recipientId || "",
    paystackSubaccountCode: subaccount?.subaccountCode || "",
    paystackSubaccountId: subaccount?.subaccountId || "",
    subaccountRegistrationStatus,
    ownershipMatchStatus: "matched",
    manualReviewStatus: "approved",
    verificationMethod: "seller_phone_otp",
    verificationFailureReason: "",
    reviewedBy: null,
    reviewedAt: null,
    reviewReason: "",
  };
  const destination = await SellerPayoutDestination.findOneAndUpdate(
    { seller: req.user.id },
    { $set: payload, $unset: {
      pendingResolvedNameEncrypted: 1,
      pendingResolvedNumberEncrypted: 1,
      pendingResolvedAt: 1,
      providerResolvedNameEncrypted: 1,
      identityLegalNameEncrypted: 1,
      identityVerifiedAt: 1,
      identityVerificationMethod: 1,
      identityEvidenceReference: 1,
    }, $setOnInsert: { seller: req.user.id } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  ).select("+accountNameEncrypted -accountNumberEncrypted").lean();

  await logAudit(req, {
    action: "seller_payout_details_confirmed",
    targetType: "seller_payout_destination",
    targetId: destination._id,
    targetLabel: providerName,
    reason: "Seller confirmed that the submitted payout account details are accurate and accepts responsibility for errors.",
    meta: { method, providerName, accountLast4: destination.accountLast4, sellerConfirmedAt: now },
  });

  res.json({
    message: "Your payout details have been saved. You can now publish products. LUMORA will use the details you confirmed.",
    destination: mask(destination),
  });
};

exports.deleteMyPayoutDestination = async (req, res) => {
  // Never let a seller remove the destination while live products or unpaid
  // seller allocations still depend on it.
  const [liveProduct, unsettledAllocation] = await Promise.all([
    Product.exists({ createdBy: req.user.id, reviewStatus: "approved" }),
    SubOrder.exists({ seller: req.user.id, status: { $ne: "cancelled" }, payoutStatus: { $nin: ["paid", "test_completed"] } }),
  ]);
  if (liveProduct || unsettledAllocation) {
    return res.status(409).json({
      code: "PAYOUT_DESTINATION_IN_USE",
      message: "Payout details cannot be removed while you have live products or unsettled orders. Hide or remove your live products and wait for outstanding seller balances to be settled first.",
    });
  }

  const existing = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("updatedBySellerAt updatedAt").lean();
  if (existing) {
    const nextEditableAt = getNextEditableAt(existing);
    if (nextEditableAt && nextEditableAt.getTime() > Date.now()) {
      return res.status(429).json({ code: "PAYOUT_DETAILS_EDIT_LOCKED", nextEditableAt, message: `Payout details cannot be changed or removed until ${nextEditableAt.toLocaleString()}.` });
    }
  }
  await SellerPayoutDestination.deleteOne({ seller: req.user.id });
  res.json({ message: "Payout details removed. Add and confirm new details before publishing products again." });
};
