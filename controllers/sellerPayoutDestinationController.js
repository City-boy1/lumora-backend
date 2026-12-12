const SellerPayoutDestination = require("../models/sellerPayoutDestination");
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

exports.registerMyMobileMoneyRecipient = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNameEncrypted +accountNumberEncrypted +paystackRecipientCode");
  if (!destination || destination.method !== "mobile_money" || destination.status === "rejected") return res.status(404).json({ message: "Save an active Mobile Money destination first." });
  if (destination.recipientRegistrationStatus === "created" && destination.paystackRecipientCode) {
    return res.json({ message: "Your Paystack recipient is already registered. Ownership is not independently verified, so manual review is still required.", destination: mask(destination) });
  }
  const providers = await listPayoutProviders({ method: "mobile_money" });
  const provider = providers.find((item) => item.name.toLowerCase() === destination.providerName.toLowerCase());
  if (!provider) return res.status(400).json({ message: "Select a Mobile Money network returned by Paystack." });
  const number = decrypt(destination.accountNumberEncrypted);
  const normalized = number.startsWith("+233") ? `0${number.slice(4)}` : number;
  if (!/^0\d{9}$/.test(normalized)) return res.status(400).json({ message: "Enter a Ghanaian Mobile Money number in 0XXXXXXXXX or +233XXXXXXXXX format." });
  const claim = await SellerPayoutDestination.updateOne({
    _id: destination._id, status: "pending_verification", recipientRegistrationStatus: "not_started",
    paystackRecipientCode: { $in: ["", null] },
  }, { $set: { recipientRegistrationStatus: "creating", recipientRegistrationStartedAt: new Date(), providerCode: provider.code } });
  if (claim.modifiedCount !== 1) return res.status(409).json({ message: "Recipient registration is already in progress or needs review. Contact support before retrying." });
  try {
    const recipient = await createTransferRecipient({
      type: "mobile_money", name: decrypt(destination.accountNameEncrypted),
      accountNumber: normalized, bankCode: provider.code,
      metadata: { sellerId: String(req.user.id), destinationId: String(destination._id) },
    });
    await SellerPayoutDestination.updateOne({ _id: destination._id, recipientRegistrationStatus: "creating" }, {
      $set: { recipientRegistrationStatus: "created", paystackRecipientCode: recipient.recipientCode, status: "pending_verification", manualReviewStatus: "not_reviewed", verificationMethod: null },
    });
    await logAudit(req, {
      action: "seller_payout_recipient_registered", targetType: "seller_payout_destination",
      targetId: destination._id, targetLabel: destination.providerName,
      reason: "Paystack Mobile Money recipient created; ownership remains subject to manual verification.",
      meta: { method: "mobile_money", providerName: destination.providerName, accountLast4: destination.accountLast4 },
    });
    const updated = await SellerPayoutDestination.findById(destination._id).lean();
    res.json({ message: "Paystack Mobile Money recipient registered. This does not prove ownership; manual review is required and payouts remain disabled.", destination: mask(updated) });
  } catch (error) {
    await SellerPayoutDestination.updateOne({ _id: destination._id, recipientRegistrationStatus: "creating" }, { $set: { recipientRegistrationStatus: "needs_review" } });
    res.status(error.statusCode || 502).json({ message: "Recipient registration has an uncertain result and is locked for review to prevent duplicates. Contact support before retrying." });
  }
};

exports.verifyMyPayoutDestination = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("+accountNameEncrypted +accountNumberEncrypted +paystackRecipientCode");
  if (!destination || destination.status === "rejected") return res.status(404).json({ message: "Save an active payout destination first." });
  if (destination.recipientRegistrationStatus === "created" && destination.paystackRecipientCode) return res.json({ message: "Paystack recipient is already registered.", destination: mask(destination) });
  if (destination.method !== "bank") return res.status(409).json({ message: "Mobile Money recipient registration is not yet available in this verification step." });
  try {
    const providers = await listPayoutProviders({ method: "bank" });
    const provider = providers.find((item) => item.name.toLowerCase() === destination.providerName.toLowerCase());
    if (!provider) return res.status(400).json({ message: "Choose a bank name returned by Paystack." });
    const accountNumber = decrypt(destination.accountNumberEncrypted);
    const resolved = await resolveBankAccount({ accountNumber, bankCode: provider.code });
    if (String(resolved.accountNumber).replace(/\D/g, "") !== accountNumber.replace(/\D/g, "")) {
      return res.status(422).json({ message: "Paystack returned a different account number. No recipient was created." });
    }
    await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: {
      providerCode: provider.code,
      pendingResolvedNameEncrypted: encrypt(resolved.accountName),
      pendingResolvedNumberEncrypted: encrypt(resolved.accountNumber),
      pendingResolvedAt: new Date(),
    } });
    res.json({
      message: "Paystack found this bank account. Confirm that the registered name belongs to you before creating the payout recipient.",
      resolvedAccountName: resolved.accountName,
      accountLast4: resolved.accountNumber.slice(-4),
      confirmationRequired: true,
    });
  } catch (error) {
    res.status(error.statusCode || 502).json({ message: error.statusCode === 503 ? error.message : "Paystack could not resolve this bank account. Your destination remains unverified." });
  }
};

exports.confirmMyPayoutDestination = async (req, res) => {
  const confirmed = req.body?.confirm === true;
  if (!confirmed) return res.status(400).json({ message: "Confirm that the resolved bank account belongs to you." });
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNameEncrypted +accountNumberEncrypted +pendingResolvedNameEncrypted +pendingResolvedNumberEncrypted +paystackRecipientCode");
  if (!destination || destination.method !== "bank" || !destination.pendingResolvedAt ||
      Date.now() - new Date(destination.pendingResolvedAt).getTime() > 10 * 60 * 1000) {
    return res.status(409).json({ message: "The bank verification has expired. Resolve the account again." });
  }
  const claim = await SellerPayoutDestination.updateOne({ _id: destination._id, recipientRegistrationStatus: "not_started", pendingResolvedAt: destination.pendingResolvedAt, paystackRecipientCode: { $in: ["", null] } }, { $set: { recipientRegistrationStatus: "creating", recipientRegistrationStartedAt: new Date() } });
  if (claim.modifiedCount !== 1) return res.status(409).json({ message: "Recipient registration is already in progress or needs review. Do not retry; contact LUMORA support if the status does not update." });
  try {
    const resolvedName = decrypt(destination.pendingResolvedNameEncrypted);
    const resolvedNumber = decrypt(destination.pendingResolvedNumberEncrypted);
    const recipient = await createTransferRecipient({
      type: "ghipss", name: resolvedName, accountNumber: resolvedNumber,
      bankCode: destination.providerCode,
      metadata: { sellerId: String(req.user.id), destinationId: String(destination._id) },
    });
    await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: {
      status: "verified", manualReviewStatus: "not_reviewed", paystackRecipientCode: recipient.recipientCode, recipientRegistrationStatus: "created",
      providerVerifiedAt: new Date(), verificationMethod: "paystack_bank_resolve", providerResolvedNameEncrypted: encrypt(resolvedName), ownershipMatchStatus: "pending",
      reviewedBy: null, reviewedAt: new Date(), reviewReason: "Seller confirmed Paystack-resolved bank account name before recipient creation.",
    }, $unset: { pendingResolvedNameEncrypted: 1, pendingResolvedNumberEncrypted: 1, pendingResolvedAt: 1, identityLegalNameEncrypted: 1, identityVerifiedAt: 1, identityVerificationMethod: 1, identityEvidenceReference: 1 } });
    await logAudit(req, {
      action: "seller_payout_destination_provider_verified", targetType: "seller_payout_destination",
      targetId: destination._id, targetLabel: destination.providerName,
      reason: "Seller confirmed the Paystack-resolved bank account before recipient registration.",
      meta: { method: "bank", providerName: destination.providerName, accountLast4: destination.accountLast4, verificationMethod: "paystack_bank_resolve" },
    });
    const updated = await SellerPayoutDestination.findById(destination._id).lean();
    res.json({ message: "Paystack recipient registered. Automated payouts remain disabled.", destination: mask(updated) });
  } catch (error) {
    await SellerPayoutDestination.updateOne({ _id: destination._id, recipientRegistrationStatus: "creating" }, { $set: { recipientRegistrationStatus: "needs_review" } });
    res.status(error.statusCode || 502).json({ message: "Paystack recipient registration has an uncertain result. It has been locked for review to prevent duplicate recipients. Contact LUMORA support before retrying." });
  }
};

exports.getMyPayoutDestination = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("-accountNameEncrypted -accountNumberEncrypted").lean();
  res.json({ destination: destination ? mask(destination) : null });
};

exports.saveMyPayoutDestination = async (req, res) => {
  const method = clean(req.body?.method, 20);
  const providerName = clean(req.body?.providerName, 100);
  const accountName = clean(req.body?.accountName, 100);
  const accountNumber = clean(req.body?.accountNumber, 30).replace(/[\s-]/g, "");
  if (!["bank", "mobile_money"].includes(method)) return res.status(400).json({ message: "Choose bank or Mobile Money." });
  if (providerName.length < 2 || accountName.length < 2) return res.status(400).json({ message: "Enter the provider and account holder name." });
  if (method === "bank" && !/^\d{6,20}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid bank account number." });
  if (method === "mobile_money" && !/^\+?\d{9,15}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid Mobile Money number, including country code where needed." });

  try {
    const payload = {
      method, providerName, accountNameEncrypted: encrypt(accountName),
      accountNumberEncrypted: encrypt(accountNumber),
      accountLast4: accountNumber.slice(-4),
      status: "pending_verification", recipientRegistrationStatus: "not_started", recipientRegistrationStartedAt: null, manualReviewStatus: "not_reviewed", verificationMethod: null, reviewedBy: null, reviewedAt: null, reviewReason: "", providerVerifiedAt: null, updatedBySellerAt: new Date(),
    };
    const destination = await SellerPayoutDestination.findOneAndUpdate(
      { seller: req.user.id },
      { $set: payload, $unset: { providerCode: 1, paystackRecipientCode: 1, pendingResolvedNameEncrypted: 1, pendingResolvedNumberEncrypted: 1, pendingResolvedAt: 1, providerResolvedNameEncrypted: 1, identityLegalNameEncrypted: 1, identityVerifiedAt: 1, identityVerificationMethod: 1, identityEvidenceReference: 1, ownershipMatchStatus: 1 }, $setOnInsert: { seller: req.user.id } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    ).select("-accountNameEncrypted -accountNumberEncrypted").lean();
    res.json({ message: "Payout destination saved securely. It is pending verification and cannot yet be used for a payout.", destination: mask(destination) });
  } catch (error) {
    if (error.statusCode === 503) return res.status(503).json({ message: error.message });
    throw error;
  }
};

exports.deleteMyPayoutDestination = async (req, res) => {
  await SellerPayoutDestination.deleteOne({ seller: req.user.id, status: { $ne: "verified" } });
  const remaining = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("status").lean();
  if (remaining) return res.status(409).json({ message: "A verified payout destination must be reviewed by support before it can be removed." });
  res.json({ message: "Payout destination removed." });
};
