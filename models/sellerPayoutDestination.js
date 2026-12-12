const mongoose = require("mongoose");

const sellerPayoutDestinationSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
  method: { type: String, enum: ["bank", "mobile_money"], required: true },
  providerName: { type: String, required: true, trim: true, maxlength: 100 },
  accountNameEncrypted: { type: String, required: true, select: false },
  accountNumberEncrypted: { type: String, required: true, select: false },
  accountLast4: { type: String, required: true },
  providerCode: { type: String, default: "" },
  paystackRecipientCode: { type: String, default: "", select: false },
  recipientRegistrationStatus: { type: String, enum: ["not_started", "creating", "created", "needs_review"], default: "not_started", index: true },
  recipientRegistrationStartedAt: { type: Date, default: null },
  providerVerifiedAt: { type: Date, default: null },
  pendingResolvedNameEncrypted: { type: String, default: "", select: false },
  pendingResolvedNumberEncrypted: { type: String, default: "", select: false },
  pendingResolvedAt: { type: Date, default: null },
  manualReviewStatus: { type: String, enum: ["not_reviewed", "approved", "rejected"], default: "not_reviewed", index: true },
  status: { type: String, enum: ["pending_verification", "verified", "rejected"], default: "pending_verification", index: true },
  updatedBySellerAt: { type: Date, default: Date.now },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  reviewedAt: { type: Date, default: null },
  reviewReason: { type: String, default: "", maxlength: 500 },
  verificationMethod: { type: String, enum: ["paystack_bank_resolve", "manual_admin_review", null], default: null },
}, { timestamps: true });

module.exports = mongoose.model("SellerPayoutDestination", sellerPayoutDestinationSchema);
