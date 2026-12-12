const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const { encrypt, decrypt } = require("../services/payoutDestinationCrypto");
const { logAudit } = require("../utils/audit");

const clean = (value, max = 100) => typeof value === "string" ? value.trim().slice(0, max) : "";

const mask = (doc) => ({
  method: doc.method,
  providerName: doc.providerName,
  accountLast4: doc.accountLast4,
  enteredAccountName: doc.accountNameEncrypted ? decrypt(doc.accountNameEncrypted) : "",
  status: doc.status,
  sellerConfirmedAt: doc.sellerConfirmedAt || null,
  sellerConfirmationVersion: doc.sellerConfirmationVersion || "",
  updatedAt: doc.updatedAt,
});

exports.getMyPayoutDestination = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNameEncrypted -accountNumberEncrypted").lean();
  res.json({ destination: destination ? mask(destination) : null });
};

exports.saveMyPayoutDestination = async (req, res) => {
  const method = clean(req.body?.method, 20);
  const providerName = clean(req.body?.providerName, 100);
  const accountName = clean(req.body?.accountName, 100);
  let accountNumber = clean(req.body?.accountNumber, 30).replace(/[\\s-]/g, "");

  if (req.body?.confirmResponsibility !== true) {
    return res.status(400).json({ message: "Please confirm that your payout details are correct and that you are responsible for any errors." });
  }
  if (!["bank", "mobile_money"].includes(method)) return res.status(400).json({ message: "Choose bank or Mobile Money." });
  if (providerName.length < 2) return res.status(400).json({ message: "Enter your bank or Mobile Money network." });
  if (accountName.length < 2) return res.status(400).json({ message: "Enter the account holder's name." });

  const existing = await SellerPayoutDestination.findOne({ seller: req.user.id })
    .select("+accountNumberEncrypted +accountNameEncrypted");
  if (!accountNumber && existing && existing.method === method && existing.providerName === providerName) {
    accountNumber = decrypt(existing.accountNumberEncrypted);
  }
  if (!accountNumber) return res.status(400).json({ message: "Enter your bank account number or Mobile Money number." });
  if (method === "bank" && !/^\\d{6,20}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid bank account number." });
  if (method === "mobile_money" && !/^\\+?\\d{9,15}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid Mobile Money number." });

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
    providerCode: "",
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
  await SellerPayoutDestination.deleteOne({ seller: req.user.id });
  res.json({ message: "Payout details removed. Add and confirm new details before publishing products again." });
};
