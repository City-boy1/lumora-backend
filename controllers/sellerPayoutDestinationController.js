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
  .normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
  .split(/\s+/).filter(Boolean).sort().join(" ");

async function verifyAndRegisterDestination(req, res) {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNameEncrypted +accountNumberEncrypted +pendingResolvedNameEncrypted +pendingResolvedNumberEncrypted +paystackRecipientCode");
  if (!destination || destination.status === "rejected") return res.status(404).json({ message: "Save an active payout destination first." });
  if (destination.status === "verified" && destination.manualReviewStatus === "approved" &&
      destination.ownershipMatchStatus === "matched" && destination.paystackRecipientCode) {
    return res.json({ message: "Your payout account is verified and ready for seller settlements.", destination: mask(destination) });
  }

  const enteredName = decrypt(destination.accountNameEncrypted);
  const accountNumber = decrypt(destination.accountNumberEncrypted);
  let resolved;
  let recipientType;
  let providerCode;

  try {
    if (destination.method === "bank") {
      const providers = await listPayoutProviders({ method: "bank" });
      const provider = providers.find(item => item.name.toLowerCase() === destination.providerName.toLowerCase());
      if (!provider) return res.status(400).json({ message: "Choose a bank returned by the payment provider." });
      resolved = await resolveBankAccount({ accountNumber, bankCode: provider.code });
      if (String(resolved.accountNumber).replace(/\D/g, "") !== accountNumber.replace(/\D/g, "")) {
        return res.status(422).json({ message: "The bank provider returned a different account number. No recipient was created." });
      }
      recipientType = "ghipss";
      providerCode = provider.code;
    } else {
      resolved = await verifyMobileMoneyWallet({ providerName: destination.providerName, accountNumber });
      const providers = await listPayoutProviders({ method: "mobile_money" });
      const provider = providers.find(item => item.name.toLowerCase() === destination.providerName.toLowerCase());
      if (!provider) return res.status(400).json({ message: "This Mobile Money network is not enabled for Paystack payouts." });
      recipientType = "mobile_money";
      providerCode = provider.code;
    }
  } catch (error) {
    await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: {
      status: "pending_verification", manualReviewStatus: "not_reviewed",
      ownershipMatchStatus: "pending",
      verificationFailureReason: String(error.message || "Provider could not verify the account.").slice(0, 300),
    } });
    return res.status(error.statusCode || 502).json({ message: error.message || "We could not verify this account right now. Check the details and try again." });
  }

  const resolvedName = String(resolved.accountName || "").trim();
  const enteredNormalized = normalizeAccountName(enteredName);
  const resolvedNormalized = normalizeAccountName(resolvedName);
  await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: {
    providerCode,
    providerResolvedNameEncrypted: encrypt(resolvedName),
    providerVerifiedAt: new Date(),
    verificationFailureReason: "",
  } });

  if (!enteredNormalized || enteredNormalized !== resolvedNormalized) {
    await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: {
      status: "pending_verification",
      manualReviewStatus: "not_reviewed",
      ownershipMatchStatus: "mismatch",
      verificationFailureReason: "The name registered to this account does not match your LUMORA profile name. Update your profile name or use an account registered in your name.",
    } });
    await logAudit(req, {
      action: "seller_payout_name_mismatch",
      targetType: "seller_payout_destination",
      targetId: destination._id,
      targetLabel: destination.providerName,
      reason: "Provider returned an account name that did not match the seller-entered account holder name.",
      meta: { method: destination.method, providerName: destination.providerName, accountLast4: destination.accountLast4 },
    });
    return res.status(422).json({
      code: "PAYOUT_ACCOUNT_NAME_MISMATCH",
      message: "The account name does not match your LUMORA profile name. Please check the number, or update your profile name if it is not your legal name.",
      resolvedAccountName: resolvedName,
      accountLast4: destination.accountLast4,
    });
  }

  const claim = await SellerPayoutDestination.updateOne({
    _id: destination._id,
    updatedBySellerAt: destination.updatedBySellerAt,
    status: { $ne: "rejected" },
    recipientRegistrationStatus: { $in: ["not_started", "needs_review", "created"] },
  }, { $set: {
    recipientRegistrationStatus: "creating",
    recipientRegistrationStartedAt: new Date(),
    providerCode,
  } });
  if (claim.modifiedCount !== 1) {
    return res.status(409).json({ message: "Verification is already being completed. Refresh the payout status before trying again." });
  }

  try {
    let recipientCode = destination.paystackRecipientCode;
    if (!recipientCode) {
      const recipient = await createTransferRecipient({
        type: recipientType,
        name: resolvedName,
        accountNumber: destination.method === "bank" ? resolved.accountNumber : resolved.accountNumber,
        bankCode: providerCode,
        metadata: { sellerId: String(req.user.id), destinationId: String(destination._id) },
      });
      recipientCode = recipient.recipientCode;
    }
    const updated = await SellerPayoutDestination.findOneAndUpdate(
      { _id: destination._id, recipientRegistrationStatus: "creating", updatedBySellerAt: destination.updatedBySellerAt },
      { $set: {
        status: "verified",
        manualReviewStatus: "approved",
        ownershipMatchStatus: "matched",
        identityVerifiedAt: new Date(),
        identityVerificationMethod: "provider_name_match",
        identityEvidenceReference: destination.method === "bank" ? "paystack_bank_account_resolve" : "hubtel_mobile_money_name_enquiry",
        verificationMethod: destination.method === "bank" ? "paystack_bank_resolve" : "provider_name_match",
        recipientRegistrationStatus: "created",
        paystackRecipientCode: recipientCode,
        providerVerifiedAt: new Date(),
        reviewedAt: new Date(),
        reviewedBy: null,
        reviewReason: "Automatically verified: provider-registered account name matched the seller-entered account name.",
        verificationFailureReason: "",
      } },
      { new: true }
    );
    if (!updated) return res.status(409).json({ message: "The payout details changed during verification. Please refresh and verify again." });
    await logAudit(req, {
      action: "seller_payout_destination_auto_verified",
      targetType: "seller_payout_destination",
      targetId: destination._id,
      targetLabel: destination.providerName,
      reason: "Provider-resolved account name matched the seller-entered account name and an active Paystack recipient was registered.",
      meta: { method: destination.method, providerName: destination.providerName, accountLast4: destination.accountLast4, verificationMethod: updated.verificationMethod },
    });
    return res.json({ message: "Your payout account name matches the registered account. Your payout destination is verified and ready for future settlements.", destination: mask(updated) });
  } catch (error) {
    await SellerPayoutDestination.updateOne({ _id: destination._id, recipientRegistrationStatus: "creating" }, { $set: {
      recipientRegistrationStatus: "needs_review",
      status: "pending_verification",
      manualReviewStatus: "not_reviewed",
      ownershipMatchStatus: "pending",
      verificationFailureReason: "The account name matched, but Paystack recipient registration needs reconciliation. No payout is enabled yet.",
    } });
    return res.status(error.statusCode || 502).json({ message: "The account name matched, but payout setup could not be completed. Your details are saved safely; please retry later or contact support." });
  }
}

exports.registerMyMobileMoneyRecipient = async (req, res) => verifyAndRegisterDestination(req, res);
exports.verifyMyPayoutDestination = async (req, res) => verifyAndRegisterDestination(req, res);
exports.confirmMyPayoutDestination = async (req, res) => verifyAndRegisterDestination(req, res);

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
  if (providerName.length < 2) return res.status(400).json({ message: "Choose a bank or Mobile Money network." });
  const sellerProfile = await User.findById(req.user.id).select("name").lean();
  const profileName = String(sellerProfile?.name || "").trim();
  if (profileName.length < 2) return res.status(409).json({ message: "Add your full name to your LUMORA profile before setting up payouts." });
  if (method === "bank" && !/^\d{6,20}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid bank account number." });
  if (method === "mobile_money" && !/^\+?\d{9,15}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid Mobile Money number, including country code where needed." });

  try {
    const payload = {
      method, providerName, accountNameEncrypted: encrypt(profileName),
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
