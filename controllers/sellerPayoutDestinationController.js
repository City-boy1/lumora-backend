const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const { encrypt, decrypt } = require("../services/payoutDestinationCrypto");
const { logAudit } = require("../utils/audit");
const { listPayoutProviders } = require("../services/paymentService");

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
  if (method === "mobile_money") return res.json({ providers: GHANA_MOBILE_NETWORKS.map((network) => ({ name: network.name, label: network.label, code: "" })) });
  const providers = await listPayoutProviders({ method: "bank" });
  res.json({ providers: providers.map(({ name, code }) => ({ name, code })) });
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
  const accountName = clean(req.body?.accountName, 100);
  let accountNumber = clean(req.body?.accountNumber, 30).replace(/[ ()-]/g, "");

  if (req.body?.confirmResponsibility !== true) {
    return res.status(400).json({ message: "Please confirm that your payout details are correct and that you are responsible for any errors." });
  }
  if (!["bank", "mobile_money"].includes(method)) return res.status(400).json({ message: "Choose bank or Mobile Money." });
  if (providerName.length < 2) return res.status(400).json({ message: "Choose your bank or Mobile Money network." });
  if (method === "mobile_money" && !GHANA_MOBILE_NETWORKS.some((network) => network.name === providerName)) return res.status(400).json({ message: "Choose a supported Ghana mobile network." });
  if (method === "bank") {
    if (!providerCode) return res.status(400).json({ message: "Choose a bank from the list." });
    const banks = await listPayoutProviders({ method: "bank" });
    if (!banks.some((bank) => bank.name === providerName && bank.code === providerCode)) return res.status(400).json({ message: "Choose a valid bank from the list." });
  }
  if (accountName.length < 2) return res.status(400).json({ message: "Enter the account holder's name." });

  const existing = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNumberEncrypted +accountNameEncrypted");
  if (existing) {
    const nextEditableAt = getNextEditableAt(existing);
    if (nextEditableAt && nextEditableAt.getTime() > Date.now()) {
      return res.status(429).json({
        code: "PAYOUT_DETAILS_EDIT_LOCKED",
        nextEditableAt,
        message: `For security, payout details can only be changed once every 7 days. You can edit them again on ${nextEditableAt.toLocaleString()}.`,
      });
    }
  }
  if (!accountNumber && existing && existing.method === method && existing.providerName === providerName) {
    accountNumber = decrypt(existing.accountNumberEncrypted);
  }
  if (!accountNumber) return res.status(400).json({ message: "Enter your bank account number or Mobile Money number." });
  if (method === "bank" && !/^\d{6,20}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid bank account number." });
  if (method === "mobile_money" && !/^(?:0\d{9}|\+?233\d{9})$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid Ghana Mobile Money number (e.g. 0241234567 or +233241234567)." });

  const now = new Date();
  const payload = {
    method,
    providerName,
    accountNameEncrypted: encrypt(accountName),
    accountNumberEncrypted: encrypt(accountNumber),
    accountLast4: accountNumber.slice(-4),
    status: "confirmed",
    sellerConfirmedAt: now,
    sellerConfirmationVersion: "seller-payout-responsibility-v1",
    updatedBySellerAt: now,
    // Clear obsolete provider-verification state. Payout details are seller-confirmed,
    // not verified through Paystack or manually approved by an admin.
    recipientRegistrationStatus: "not_started",
    paystackRecipientCode: "",
    ownershipMatchStatus: "pending",
    manualReviewStatus: "not_reviewed",
    verificationMethod: null,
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
