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

exports.verifyMyPayoutDestination = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("+accountNameEncrypted +accountNumberEncrypted");
  if (!destination) return res.status(404).json({ message: "Save a payout destination first." });
  if (destination.status === "verified" && destination.verificationMethod === "paystack_bank_resolve") {
    return res.json({ message: "This bank destination has already been verified with Paystack.", destination: mask(destination) });
  }
  if (destination.method !== "bank") {
    return res.status(409).json({ message: "Automated ownership verification for this Mobile Money provider is not available yet. Your details remain saved but cannot receive automated payouts." });
  }
  try {
    const providers = await listPayoutProviders({ method: "bank" });
    const provider = providers.find((item) => item.name.toLowerCase() === destination.providerName.toLowerCase());
    if (!provider) return res.status(400).json({ message: "Choose a bank name returned by Paystack. Check the provider name and try again." });
    const accountNumber = decrypt(destination.accountNumberEncrypted);
    const expectedName = decrypt(destination.accountNameEncrypted);
    const resolved = await resolveBankAccount({ accountNumber, bankCode: provider.code });
    const normalize = (value) => String(value || "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (normalize(resolved.accountNumber) !== normalize(accountNumber) || normalize(resolved.accountName) !== normalize(expectedName)) {
      await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: { status: "pending_verification", verificationMethod: null, reviewedBy: null, reviewedAt: null, reviewReason: "Paystack account-name verification did not match the submitted seller details." }, $unset: { paystackRecipientCode: 1, providerCode: 1 } });
      return res.status(422).json({ message: "The registered bank account name does not match the account holder name you entered. Check the details before trying again." });
    }
    const recipient = await createTransferRecipient({
      type: "ghipss", name: resolved.accountName, accountNumber: resolved.accountNumber, bankCode: provider.code,
      metadata: { sellerId: String(req.user.id), destinationId: String(destination._id) },
    });
    await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: {
      status: "verified", providerCode: provider.code, paystackRecipientCode: recipient.recipientCode,
      providerVerifiedAt: new Date(), verificationMethod: "paystack_bank_resolve",
      reviewedBy: null, reviewedAt: new Date(), reviewReason: "Account name and number matched Paystack bank resolution.",
    } });
    await logAudit(req, {
      action: "seller_payout_destination_provider_verified", targetType: "seller_payout_destination",
      targetId: destination._id, targetLabel: destination.providerName,
      reason: "Paystack bank account resolution matched the submitted account holder name.",
      meta: { method: "bank", providerName: destination.providerName, accountLast4: destination.accountLast4, verificationMethod: "paystack_bank_resolve" },
    });
    const updated = await SellerPayoutDestination.findById(destination._id).lean();
    res.json({ message: "Bank account name matched Paystack and a transfer recipient was registered. Automated payouts are still disabled.", destination: mask(updated) });
  } catch (error) {
    res.status(error.statusCode || 502).json({ message: error.statusCode === 503 ? error.message : "Paystack could not verify this bank destination right now. Your saved details have not been approved for payouts." });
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
      status: "pending_verification", updatedBySellerAt: new Date(),
    };
    const destination = await SellerPayoutDestination.findOneAndUpdate(
      { seller: req.user.id },
      { $set: payload, $setOnInsert: { seller: req.user.id } },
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
