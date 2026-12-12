const mongoose = require("mongoose");
const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const { logAudit } = require("../utils/audit");
const { asyncHandler, HttpError, requireObjectId, requireText, parsePage, oneOf } = require("../utils/validate");

exports.listPayoutDestinationsForReview = asyncHandler(async (req, res) => {
  const page = parsePage(req.query.page);
  const status = oneOf(req.query.status, ["pending_verification", "verified", "rejected", "manual_review_approved", "manual_review_rejected"], "status") || "pending_verification";
  const limit = 20;
  const filter = status === "manual_review_approved"
    ? { manualReviewStatus: "approved" }
    : status === "manual_review_rejected"
      ? { manualReviewStatus: "rejected" }
      : { status };
  const [rows, total] = await Promise.all([
    SellerPayoutDestination.find(filter)
      .sort({ updatedBySellerAt: 1, _id: 1 })
      .skip((page - 1) * limit).limit(limit)
      .select("seller method providerName accountLast4 status manualReviewStatus updatedBySellerAt reviewedAt reviewReason verificationMethod providerVerifiedAt")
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
      submittedAt: row.updatedBySellerAt,
      reviewedAt: row.reviewedAt || null,
      reviewReason: row.reviewReason || "",
      verificationMethod: row.verificationMethod || null,
    })),
    pagination: { page, pages: Math.max(1, Math.ceil(total / limit)), total, limit },
  });
});

exports.reviewPayoutDestination = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "destination id");
  const action = oneOf(req.body?.action, ["approve", "reject"], "review action");
  if (!action) throw new HttpError(400, "Choose approve or reject.");
  const reason = requireText(req.body?.reason, { min: 5, max: 500, label: "Review reason" });
  const nextStatus = action === "reject" ? "rejected" : "pending_verification";
  const destination = await SellerPayoutDestination.findOneAndUpdate(
    { _id: new mongoose.Types.ObjectId(id), status: "pending_verification" },
    { $set: {
      status: nextStatus,
      manualReviewStatus: action === "approve" ? "approved" : "rejected",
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
    meta: { method: destination.method, providerName: destination.providerName, accountLast4: destination.accountLast4, verificationMethod: "manual_admin_review" },
  });
  res.json({
    message: action === "approve" ? "Destination marked as manually reviewed." : "Destination rejected.",
    destination: { id: String(destination._id), status: destination.status, reviewedAt: destination.reviewedAt, reviewReason: destination.reviewReason },
  });
});
