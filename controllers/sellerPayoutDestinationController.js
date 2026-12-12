const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const User = require("../models/user");
const { encrypt, decrypt } = require("../services/payoutDestinationCrypto");
const { listPayoutProviders, resolveBankAccount, createTransferRecipient } = require("../services/paymentService");
const { logAudit } = require("../utils/audit");

const clean = (value, max = 100) => typeof value === "string" ? value.trim().slice(0, max) : "";
const mask = (doc) => ({
  method: doc.method,
  providerName: doc.providerName,
  accountLast4: doc.accountLast4,
  status: doc.status,
  recipientRegistrationStatus: doc.recipientRegistrationStatus || "not_started",
  manualReviewStatus: doc.manualReviewStatus || "not_reviewed",
  verificationMethod: doc.verificationMethod || null,
  providerVerifiedAt: doc.providerVerifiedAt || null,
  ownershipMatchStatus: doc.ownershipMatchStatus || "pending",
  enteredAccountName: doc.accountNameEncrypted ? decrypt(doc.accountNameEncrypted) : "",
  providerResolvedAccountName: doc.providerResolvedNameEncrypted ? decrypt(doc.providerResolvedNameEncrypted) : "",
  confirmationRequired: doc.ownershipMatchStatus === "matched" && doc.status !== "verified",
  verificationFailureReason: doc.verificationFailureReason || "",
  updatedAt: doc.updatedAt,
});

exports.listMyPayoutProviders = async (req, res) => {
  const method = clean(req.query?.method, 20);
  if (!["bank", "mobile_money"].includes(method)) return res.status(400).json({ message: "Choose bank or Mobile Money." });
  try {
    const providers = await listPayoutProviders({ method });
    res.json({ providers });
  } catch (error) {
    res.status(error.statusCode || 502).json({ message: "Paystack payout providers are temporarily unavailable." });
  }
};

const { verifyMobileMoneyWallet } = require("../services/mobileMoneyNameVerification");

const normalizeAccountName = (value) => String(value || "")
  .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
  .split(/\s+/).filter(Boolean).sort().join(" ");

const normalizeGhanaNumber = (value) => {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("233") && digits.length === 12) return `0${digits.slice(3)}`;
  return digits;
};

exports.verifyMyPayoutDestination = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNameEncrypted +accountNumberEncrypted");
  if (!destination || destination.status === "rejected") {
    return res.status(404).json({ message: "Save your payout account details first." });
  }

  const enteredName = decrypt(destination.accountNameEncrypted);
  const accountNumber = decrypt(destination.accountNumberEncrypted);
  let resolved;
  let providerCode = "";

  try {
    if (destination.method === "bank") {
      const providers = await listPayoutProviders({ method: "bank" });
      const provider = providers.find((item) => item.name.toLowerCase() === destination.providerName.toLowerCase());
      if (!provider) return res.status(400).json({ message: "Choose a bank supported by the payment provider." });
      resolved = await resolveBankAccount({ accountNumber, bankCode: provider.code });
      if (String(resolved.accountNumber).replace(/\D/g, "") !== accountNumber.replace(/\D/g, "")) {
        return res.status(422).json({ message: "The bank returned a different account number. No payout recipient was created." });
      }
      providerCode = provider.code;
    } else {
      resolved = await verifyMobileMoneyWallet({ providerName: destination.providerName, accountNumber });
      const providers = await listPayoutProviders({ method: "mobile_money" });
      const provider = providers.find((item) => item.name.toLowerCase() === destination.providerName.toLowerCase());
      if (!provider) return res.status(400).json({ message: "This Mobile Money network is not enabled for payouts." });
      if (normalizeGhanaNumber(resolved.accountNumber) !== normalizeGhanaNumber(accountNumber)) {
        return res.status(422).json({ message: "The Mobile Money provider returned a different number. No payout recipient was created." });
      }
      providerCode = provider.code;
    }
  } catch (error) {
    await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: {
      status: "pending_verification",
      manualReviewStatus: "not_reviewed",
      ownershipMatchStatus: "pending",
      verificationFailureReason: String(error.message || "The provider could not verify this account.").slice(0, 300),
    } });
    return res.status(error.statusCode || 502).json({ message: error.message || "We could not verify this account. Please check the details and try again." });
  }

  const resolvedName = String(resolved.accountName || "").trim();
  if (!resolvedName) {
    return res.status(422).json({ message: "The provider did not return a registered account name. This account cannot be verified yet." });
  }

  const matched = normalizeAccountName(enteredName) === normalizeAccountName(resolvedName);
  await SellerPayoutDestination.updateOne({ _id: destination._id, updatedBySellerAt: destination.updatedBySellerAt }, {
    $set: {
      providerCode,
      providerResolvedNameEncrypted: encrypt(resolvedName),
      providerVerifiedAt: new Date(),
      ownershipMatchStatus: matched ? "matched" : "mismatch",
      status: "pending_verification",
      manualReviewStatus: "not_reviewed",
      verificationFailureReason: matched ? "" : "The name entered does not match the name registered to this account.",
      pendingResolvedNameEncrypted: encrypt(resolvedName),
      pendingResolvedNumberEncrypted: encrypt(String(resolved.accountNumber || accountNumber)),
      pendingResolvedAt: new Date(),
    },
  });

  if (!matched) {
    await logAudit(req, {
      action: "seller_payout_name_mismatch",
      targetType: "seller_payout_destination",
      targetId: destination._id,
      targetLabel: destination.providerName,
      reason: "The seller-entered account holder name did not match the provider-resolved name.",
      meta: { method: destination.method, providerName: destination.providerName, accountLast4: destination.accountLast4 },
    });
    return res.status(422).json({
      code: "PAYOUT_ACCOUNT_NAME_MISMATCH",
      message: "The name does not match the name registered to this account. Check the number or correct the account holder name.",
      resolvedAccountName: resolvedName,
      accountLast4: destination.accountLast4,
    });
  }

  return res.json({
    confirmationRequired: true,
    resolvedAccountName: resolvedName,
    accountLast4: destination.accountLast4,
    message: "The provider found this registered account name. Please confirm it is the account you want LUMORA to pay.",
  });
};

exports.confirmMyPayoutDestination = async (req, res) => {
  if (req.body?.confirm !== true) return res.status(400).json({ message: "Please confirm that the registered account name is correct." });
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNameEncrypted +accountNumberEncrypted +pendingResolvedNameEncrypted +pendingResolvedNumberEncrypted +paystackRecipientCode");
  if (!destination || destination.ownershipMatchStatus !== "matched" || !destination.pendingResolvedAt ||
      Date.now() - new Date(destination.pendingResolvedAt).getTime() > 10 * 60 * 1000 ||
      destination.recipientRegistrationStatus === "created" && destination.paystackRecipientCode) {
    return res.status(409).json({ message: "Your account-name check has expired or changed. Please verify the details again." });
  }

  const enteredName = decrypt(destination.accountNameEncrypted);
  const resolvedName = decrypt(destination.pendingResolvedNameEncrypted);
  const accountNumber = decrypt(destination.pendingResolvedNumberEncrypted);
  if (!resolvedName || normalizeAccountName(enteredName) !== normalizeAccountName(resolvedName)) {
    return res.status(409).json({ message: "The account name no longer matches. Please verify your details again." });
  }

  const claim = await SellerPayoutDestination.updateOne({
    _id: destination._id,
    updatedBySellerAt: destination.updatedBySellerAt,
    ownershipMatchStatus: "matched",
    recipientRegistrationStatus: { $in: ["not_started", "needs_review"] },
  }, { $set: {
    recipientRegistrationStatus: "creating",
    recipientRegistrationStartedAt: new Date(),
  } });
  if (claim.modifiedCount !== 1) {
    return res.status(409).json({ message: "Payout setup is already being completed. Refresh and check the status." });
  }

  try {
    const recipient = await createTransferRecipient({
      type: destination.method === "bank" ? "ghipss" : "mobile_money",
      name: resolvedName,
      accountNumber,
      bankCode: destination.providerCode,
      metadata: { sellerId: String(req.user.id), destinationId: String(destination._id) },
    });
    const updated = await SellerPayoutDestination.findOneAndUpdate({
      _id: destination._id,
      recipientRegistrationStatus: "creating",
      updatedBySellerAt: destination.updatedBySellerAt,
    }, { $set: {
      status: "verified",
      manualReviewStatus: "approved",
      ownershipMatchStatus: "matched",
      identityVerifiedAt: new Date(),
      identityVerificationMethod: "provider_name_match",
      identityEvidenceReference: destination.method === "bank" ? "paystack_bank_account_resolve" : "hubtel_mobile_money_name_enquiry",
      verificationMethod: destination.method === "bank" ? "paystack_bank_resolve" : "provider_name_match",
      recipientRegistrationStatus: "created",
      paystackRecipientCode: recipient.recipientCode,
      providerVerifiedAt: new Date(),
      reviewedAt: new Date(),
      reviewedBy: null,
      reviewReason: "Seller confirmed the exact account name returned by the bank or Mobile Money provider.",
      verificationFailureReason: "",
    } }, { new: true });
    if (!updated) return res.status(409).json({ message: "The payout details changed while the recipient was being created. Please refresh." });

    await logAudit(req, {
      action: "seller_payout_destination_verified",
      targetType: "seller_payout_destination",
      targetId: destination._id,
      targetLabel: destination.providerName,
      reason: "Provider-resolved account name matched the seller-entered name and the seller confirmed the destination.",
      meta: { method: destination.method, providerName: destination.providerName, accountLast4: destination.accountLast4 },
    });
    return res.json({ message: "Your payout account is verified and ready. You can now publish products.", destination: mask(updated) });
  } catch (error) {
    await SellerPayoutDestination.updateOne({ _id: destination._id, recipientRegistrationStatus: "creating" }, { $set: {
      recipientRegistrationStatus: "needs_review",
      status: "pending_verification",
      manualReviewStatus: "not_reviewed",
      verificationFailureReason: "The account name matched, but the payout recipient could not be registered. No payout is enabled.",
    } });
    return res.status(error.statusCode || 502).json({ message: "The account name matched, but payout setup could not be completed. Your details are saved; please try again later." });
  }
};

exports.registerMyMobileMoneyRecipient = async (req, res) => verifyMyPayoutDestination(req, res);

exports.getMyPayoutDestination = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("+accountNameEncrypted -accountNumberEncrypted").lean();
  res.json({ destination: destination ? mask(destination) : null });
};

exports.saveMyPayoutDestination = async (req, res) => {
  const method = clean(req.body?.method, 20);
  const providerName = clean(req.body?.providerName, 100);
  const accountName = clean(req.body?.accountName, 100);
  const accountNumber = clean(req.body?.accountNumber, 30).replace(/[\s-]/g, "");
  if (!["bank", "mobile_money"].includes(method)) return res.status(400).json({ message: "Choose bank or Mobile Money." });
  if (providerName.length < 2) return res.status(400).json({ message: "Choose a bank or Mobile Money network." });
  if (accountName.length < 2) return res.status(400).json({ message: "Enter the name registered to this account." });
  if (method === "bank" && !/^\d{6,20}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid bank account number." });
  if (method === "mobile_money" && !/^\+?\d{9,15}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid Mobile Money number, including country code where needed." });

  const payload = {
    method,
    providerName,
    accountNameEncrypted: encrypt(accountName),
    accountNumberEncrypted: encrypt(accountNumber),
    accountLast4: accountNumber.slice(-4),
    status: "pending_verification",
    recipientRegistrationStatus: "not_started",
    recipientRegistrationStartedAt: null,
    manualReviewStatus: "not_reviewed",
    verificationMethod: null,
    reviewedBy: null,
    reviewedAt: null,
    reviewReason: "",
    providerVerifiedAt: null,
    ownershipMatchStatus: "pending",
    verificationFailureReason: "",
    updatedBySellerAt: new Date(),
  };
  const destination = await SellerPayoutDestination.findOneAndUpdate(
    { seller: req.user.id },
    { $set: payload, $unset: {
      providerCode: 1, paystackRecipientCode: 1, pendingResolvedNameEncrypted: 1,
      pendingResolvedNumberEncrypted: 1, pendingResolvedAt: 1, providerResolvedNameEncrypted: 1,
      identityLegalNameEncrypted: 1, identityVerifiedAt: 1, identityVerificationMethod: 1,
      identityEvidenceReference: 1,
    }, $setOnInsert: { seller: req.user.id } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  ).select("-accountNameEncrypted -accountNumberEncrypted").lean();

  res.json({
    message: "Payout details saved securely. Next, LUMORA will check the registered account name.",
    destination: mask(destination),
  });
};

exports.deleteMyPayoutDestination = async (req, res) => {
  await SellerPayoutDestination.deleteOne({ seller: req.user.id, status: { $ne: "verified" } });
  const remaining = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("status").lean();
  if (remaining) return res.status(409).json({ message: "A verified payout destination must be reviewed by support before it can be removed." });
  res.json({ message: "Payout destination removed." });
};
