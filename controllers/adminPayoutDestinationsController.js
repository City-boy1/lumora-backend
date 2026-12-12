const mongoose = require("mongoose");
const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const { logAudit } = require("../utils/audit");
const { decrypt, encrypt } = require("../services/payoutDestinationCrypto");
const { listTransferRecipients } = require("../services/paymentService");
const { asyncHandler, HttpError, requireObjectId, requireText, parsePage, oneOf } = require("../utils/validate");

exports.listPayoutDestinationsForReview = asyncHandler(async (req, res) => {
  const page = parsePage(req.query.page);
  const status = oneOf(req.query.status, ["all", "pending_verification", "verified", "rejected", "manual_review_approved", "manual_review_rejected", "name_mismatch", "needs_review"], "status") || "pending_verification";
  const limit = 20;
  const filter = status === "all" ? {}
    : status === "name_mismatch" ? { ownershipMatchStatus: "mismatch" }
    : status === "needs_review" ? { recipientRegistrationStatus: "needs_review" }
    : status === "manual_review_approved" ? { manualReviewStatus: "approved" }
    : status === "manual_review_rejected" ? { manualReviewStatus: "rejected" }
    : status === "pending_verification" ? { status: "pending_verification" }
    : { status };
  const [rows, total] = await Promise.all([
    SellerPayoutDestination.find(filter)
      .sort({ updatedBySellerAt: 1, _id: 1 })
      .skip((page - 1) * limit).limit(limit)
      .select("seller method providerName accountLast4 status manualReviewStatus recipientRegistrationStatus recipientRegistrationStartedAt updatedBySellerAt reviewedAt reviewReason verificationMethod providerVerifiedAt ownershipMatchStatus identityVerifiedAt identityVerificationMethod verificationFailureReason +providerResolvedNameEncrypted")
      .populate({ path: "seller", select: "name email" }).lean(),
    SellerPayoutDestination.countDocuments(filter),
  ]);
  res.json({
    destinations: rows.map((row) => ({
      id: String(row._id),
      seller: row.seller ? { id: String(row.seller._id), name: row.seller.name || "Seller", email: row.seller.email || "" } : null,
      method: row.method,
      providerName: row.providerName,
      accountLast4: row.accountLast4,
      status: row.status,
      manualReviewStatus: row.manualReviewStatus || "not_reviewed",
      providerVerifiedAt: row.providerVerifiedAt || null,
      recipientRegistrationStatus: row.recipientRegistrationStatus || "not_started",
      recipientRegistrationStartedAt: row.recipientRegistrationStartedAt || null,
      submittedAt: row.updatedBySellerAt,
      reviewedAt: row.reviewedAt || null,
      reviewReason: row.reviewReason || "",
      verificationMethod: row.verificationMethod || null,
      ownershipMatchStatus: row.ownershipMatchStatus || "pending",
      identityVerifiedAt: row.identityVerifiedAt || null,
      identityVerificationMethod: row.identityVerificationMethod || null,
      providerResolvedAccountName: row.providerResolvedNameEncrypted ? decrypt(row.providerResolvedNameEncrypted) : null,
      verificationFailureReason: row.verificationFailureReason || "",
    })),
    pagination: { page, pages: Math.max(1, Math.ceil(total / limit)), total, limit },
  });
});


exports.reconcilePayoutRecipient = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "destination id");
  const destination = await SellerPayoutDestination.findById(id)
    .select("+accountNameEncrypted +accountNumberEncrypted +pendingResolvedNameEncrypted +pendingResolvedNumberEncrypted +providerResolvedNameEncrypted +paystackRecipientCode")
    .lean();
  if (!destination) throw new HttpError(404, "Payout destination not found.");
  if (!["creating", "needs_review"].includes(destination.recipientRegistrationStatus)) {
    throw new HttpError(409, "This destination does not need recipient reconciliation.");
  }
  if (destination.recipientRegistrationStatus === "creating" &&
      Date.now() - new Date(destination.recipientRegistrationStartedAt || destination.updatedAt).getTime() < 2 * 60 * 1000) {
    throw new HttpError(409, "Recipient registration is recent. Wait at least two minutes before reconciling.");
  }

  const accountNumber = decrypt(destination.pendingResolvedNumberEncrypted || destination.accountNumberEncrypted).replace(/\D/g, "");
  const accountName = destination.providerResolvedNameEncrypted ? decrypt(destination.providerResolvedNameEncrypted) : decrypt(destination.pendingResolvedNameEncrypted || destination.accountNameEncrypted);
  const normalize = (value) => String(value || "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
  const matches = [];
  for (let page = 1; page <= 10; page += 1) {
    const result = await listTransferRecipients({ page, perPage: 100 });
    const rows = result.recipients || [];
    for (const recipient of rows) {
      const details = recipient.details || {};
      const recipientNumber = String(details.account_number || "").replace(/\D/g, "");
      const typeMatches = destination.method === "bank"
        ? recipient.type === "ghipss"
        : recipient.type === "mobile_money";
      const providerMatches = String(details.bank_code || "") === String(destination.providerCode || "");
      if (typeMatches && providerMatches && recipientNumber === accountNumber &&
          normalize(recipient.name) === normalize(accountName) &&
          recipient.recipient_code && recipient.active !== false && recipient.is_deleted !== true) {
        matches.push(recipient);
      }
    }
    if (rows.length < 100) break;
  }

  if (matches.length !== 1) {
    await SellerPayoutDestination.updateOne({ _id: id, recipientRegistrationStatus: { $in: ["creating", "needs_review"] } }, {
      $set: { recipientRegistrationStatus: "needs_review" },
    });
    return res.status(200).json({
      reconciled: false,
      matchCount: matches.length,
      message: matches.length === 0
        ? "No exact active Paystack recipient was found. No payout destination state was changed."
        : "More than one matching Paystack recipient was found. Manual investigation is required; no recipient was selected.",
    });
  }

  const recipient = matches[0];
  const update = await SellerPayoutDestination.updateOne({
    _id: id,
    recipientRegistrationStatus: { $in: ["creating", "needs_review"] },
    paystackRecipientCode: { $in: ["", null] },
  }, {
    $set: {
      recipientRegistrationStatus: "created",
      paystackRecipientCode: recipient.recipient_code,
      providerVerifiedAt: destination.method === "bank" ? (destination.providerVerifiedAt || new Date()) : destination.providerVerifiedAt,
      providerResolvedNameEncrypted: destination.providerResolvedNameEncrypted || encrypt(accountName),
      ...(destination.method === "bank" ? { status: "verified", verificationMethod: "paystack_bank_resolve", ownershipMatchStatus: "pending" } : {}),
    },
  });
  if (update.modifiedCount !== 1) throw new HttpError(409, "Destination changed during reconciliation. Refresh and try again.");

  await logAudit(req, {
    action: "seller_payout_recipient_reconciled",
    targetType: "seller_payout_destination",
    targetId: id,
    targetLabel: destination.providerName,
    reason: "Matched exactly one active Paystack transfer recipient by type, provider code, account number and normalized account name.",
    meta: { method: destination.method, accountLast4: destination.accountLast4, recipientCodeSuffix: String(recipient.recipient_code).slice(-6) },
  });
  res.json({ reconciled: true, message: "Exactly one active Paystack recipient matched and was linked. This does not enable payouts." });
});

exports.reviewPayoutDestination = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "destination id");
  const action = oneOf(req.body?.action, ["approve", "reject"], "review action");
  if (!action) throw new HttpError(400, "Choose approve or reject.");
  const reason = requireText(req.body?.reason, { min: 5, max: 500, label: "Review reason" });
  const current = await SellerPayoutDestination.findById(id).select("status method verificationMethod recipientRegistrationStatus paystackRecipientCode +providerResolvedNameEncrypted").lean();
  if (!current || !["pending_verification", "verified"].includes(current.status)) throw new HttpError(409, "This payout destination is no longer available for review.");
  if (action === "approve" && (current.recipientRegistrationStatus !== "created" || !current.paystackRecipientCode)) {
    throw new HttpError(409, "Register and reconcile the Paystack recipient before approving this destination.");
  }
  let identityLegalName = "";
  let identityMethod = "";
  let evidenceReference = "";
  if (action === "approve") {
    identityLegalName = requireText(req.body?.identityLegalName, { min: 3, max: 120, label: "Verified legal name" });
    identityMethod = oneOf(req.body?.identityVerificationMethod, ["government_id", "third_party_kyc", "in_person"], "identity verification method");
    evidenceReference = requireText(req.body?.identityEvidenceReference, { min: 6, max: 100, label: "Evidence reference" });
    if (!identityMethod) throw new HttpError(400, "Select the identity verification method.");
    if (current.method === "mobile_money") {
      throw new HttpError(409, "Mobile Money ownership cannot yet be independently verified through the connected Paystack flow. This destination must remain blocked until a supported wallet-ownership verification provider is integrated.");
    }
    if (current.method === "bank") {
      const resolvedName = current.providerResolvedNameEncrypted ? decrypt(current.providerResolvedNameEncrypted) : "";
      const normalize = (value) => String(value || "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (!resolvedName || normalize(resolvedName) !== normalize(identityLegalName)) {
        throw new HttpError(409, "The verified legal name does not match Paystack's bank account name. This destination cannot be approved.");
      }
    }
  }
  const nextStatus = action === "reject" ? "rejected" : "verified";
  const destination = await SellerPayoutDestination.findOneAndUpdate(
    { _id: new mongoose.Types.ObjectId(id), status: current.status, recipientRegistrationStatus: "created", paystackRecipientCode: { $exists: true, $ne: "" } },
    { $set: {
      status: nextStatus,
      manualReviewStatus: action === "approve" ? "approved" : "rejected",
      ...(action === "approve" ? {
        identityLegalNameEncrypted: encrypt(identityLegalName),
        identityVerifiedAt: new Date(),
        identityVerificationMethod: identityMethod,
        identityEvidenceReference: evidenceReference,
        ownershipMatchStatus: "matched",
      } : { ownershipMatchStatus: "mismatch" }),
      ...(action === "approve" && current.method === "mobile_money" ? { verificationMethod: "manual_admin_review" } : {}),
      reviewedBy: new mongoose.Types.ObjectId(req.user.id),
      reviewedAt: new Date(),
      reviewReason: reason,
    } },
    { new: true, runValidators: true }
  ).populate({ path: "seller", select: "name email" }).lean();

  if (!destination) throw new HttpError(409, "This payout destination is no longer pending review. Refresh the list.");
  await logAudit(req, {
    action: action === "approve" ? "seller_payout_destination_approved" : "seller_payout_destination_rejected",
    targetType: "seller_payout_destination",
    targetId: destination._id,
    targetLabel: destination.seller?.email || destination.providerName,
    reason,
    meta: { method: destination.method, providerName: destination.providerName, accountLast4: destination.accountLast4, verificationMethod: destination.verificationMethod || "manual_admin_review", identityVerificationMethod: identityMethod || null, identityEvidenceReference: evidenceReference || null, ownershipMatchStatus: action === "approve" ? "matched" : "mismatch" },
  });
  res.json({
    message: action === "approve" ? "Identity evidence recorded and destination ownership matched. Payout eligibility is still checked again before every transfer." : "Destination rejected and blocked from payouts.",
    destination: { id: String(destination._id), status: destination.status, reviewedAt: destination.reviewedAt, reviewReason: destination.reviewReason },
  });
});
