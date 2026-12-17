const mongoose = require("mongoose");
const { Schema } = mongoose;

const itemSchema = new Schema(
  {
    product: { type: Schema.Types.ObjectId, ref: "Product" },
    variant: { type: Schema.Types.ObjectId }, // needed to restore stock on cancel
    title: String,
    image: String,
    color: { type: String, default: "" },
    size: { type: String, default: "" },
    attributes: { type: Map, of: String, default: {} },
    unitPrice: Number,
    quantity: Number,
    lineTotal: Number,
    platformFee: { type: Number, default: 0, min: 0 },
    commissionBeforePromo: { type: Number, default: 0, min: 0 },
    sellerAmount: { type: Number, default: 0, min: 0 },
    commissionRateBps: { type: Number, default: 0, min: 0, max: 10000 },
    commissionPolicyVersion: { type: String, default: "" },
    launchPromoDiscount: { type: Number, default: 0, min: 0 },
    commissionBreakdown: [{
      fromGhs: Number,
      toGhs: { type: Number, default: null },
      rateBps: Number,
      amountGhs: Number,
      commissionGhs: Number,
      _id: false,
    }],
  },
  { _id: false }
);

const subOrderSchema = new Schema(
  {
    order: { type: Schema.Types.ObjectId, ref: "ShopOrder", required: true },
    buyer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    seller: { type: Schema.Types.ObjectId, ref: "User", required: true },
    store: { _id: Schema.Types.Mixed, name: String, logo: { type: String, default: "" } },
    items: [itemSchema],
    subtotal: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ["placed", "confirmed", "packed", "shipped", "delivered", "cancelled"],
      default: "placed",
    },
    timeline: [
      {
        status: String,
        at: { type: Date, default: Date.now },
        note: { type: String, default: "" },
        by: { type: Schema.Types.ObjectId, ref: "User" },
        _id: false,
      },
    ],
    cancelReason: { type: String, default: "" },
    cancelledBy: { type: Schema.Types.ObjectId, ref: "User", default: null }, // who (id)
    cancelledByRole: { type: String, enum: ["buyer", "seller", "admin", "system"] }, // who (role)
    sellerFault: { type: Boolean, default: false }, // counts against the seller's cancel rate
    // Buyer's request to cancel an order the seller already confirmed
    cancelRequest: {
      status: { type: String, enum: ["pending", "approved", "refused", "auto_approved"] },
      reasonCode: String,
      reason: String,
      requestedAt: Date,
      respondedAt: Date,
      respondNote: String,
    },
    deliveredAt: Date,
    receivedAt: Date,
    stockReleasedAt: { type: Date, default: null },
    receivedBy: { type: String, enum: ["buyer", "system"], default: null },
    autoReceivedAt: { type: Date, default: null },
    sellerAmount: { type: Number, default: 0, min: 0 },
    platformFee: { type: Number, default: 0, min: 0 },
    commissionBeforePromo: { type: Number, default: 0, min: 0 },
    launchPromoApplied: { type: Boolean, default: false },
    launchPromoDiscount: { type: Number, default: 0, min: 0 },
    launchPromoPolicyVersion: { type: String, default: "" },
    refundedSubtotal: { type: Number, default: 0, min: 0 },
    refundedSellerAmount: { type: Number, default: 0, min: 0 },
    refundedPlatformFee: { type: Number, default: 0, min: 0 },
    sellerFeeDeduction: { type: Number, default: 0, min: 0 },
    refundStatus: { type: String, enum: ["none", "processing", "needs_attention", "refunded", "failed"], default: "none", index: true },
    refundReference: { type: String, default: "", index: true },
    refundAmount: { type: Number, default: 0, min: 0 },
    // Atomic guard used while a buyer dispute is being created/resolved.
    disputeLock: { type: Boolean, default: false, index: true },
    payoutStatus: {
      type: String,
      enum: ["not_ready", "eligible", "queued", "paid", "held", "cancelled", "test_completed"],
      default: "not_ready",
    },
    payoutTransferReference: { type: String, default: "" },
    payoutTransferStatus: { type: String, enum: ["not_started", "initiating", "processing", "awaiting_approval", "success", "test_success", "failed", "needs_review"], default: "not_started", index: true },
    payoutTransferAttemptedAt: { type: Date, default: null },
    payoutTransferProviderId: { type: String, default: "" },
    payoutTransferDomain: { type: String, enum: ["test", "live", ""], default: "" },
    payoutTransferFailureReason: { type: String, default: "", maxlength: 300 },
    payoutTransferUpdatedAt: { type: Date, default: null },
    payoutPaidAt: { type: Date, default: null },
    payoutNote: { type: String, default: "" },
  },
  { timestamps: true }
);

subOrderSchema.index({ order: 1 });
subOrderSchema.index({ status: 1, "items.product": 1 });
subOrderSchema.index({ buyer: 1, createdAt: -1 });
subOrderSchema.index({ seller: 1, status: 1, createdAt: -1 });
subOrderSchema.index({ status: 1, createdAt: 1 }); // auto-cancel job
subOrderSchema.index({ status: 1, receivedAt: 1, deliveredAt: 1 }); // seven-day receipt auto-accept
subOrderSchema.index({ payoutTransferReference: 1 }, { unique: true, partialFilterExpression: { payoutTransferReference: { $type: "string", $gt: "" } } });
subOrderSchema.index({ "cancelRequest.status": 1, "cancelRequest.requestedAt": 1 }); // auto-approve job

module.exports = mongoose.models.SubOrder || mongoose.model("SubOrder", subOrderSchema);