const mongoose = require("mongoose");
const { Schema } = mongoose;

const orderSchema = new Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    orderStatus: { type: String, enum: ["PENDING_PAYMENT", "CANCELLED", "PAID_HELD", "DISPUTED", "REFUND_PENDING", "REFUNDED", "DISPUTE_RESOLVED"], default: "PENDING_PAYMENT", index: true },
    buyer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    idempotencyKey: { type: String, required: true },
    address: {
      fullName: String,
      region: String,
      city: String,
      line1: String,
      notes: { type: String, default: "" },
    },
    phone: String,
    subOrders: [{ type: Schema.Types.ObjectId, ref: "SubOrder" }],
    refunds: [{
      reference: { type: String, required: true },
      paystackRefundId: { type: String, default: "" },
      provider: { type: String, enum: ["paystack", "manual"], default: "paystack" },
      manualReference: { type: String, default: "" },
      replacesReference: { type: String, default: "" },
      manualRecordedBy: { type: Schema.Types.ObjectId, ref: "User" },
      manualRecordedAt: Date,
      amount: { type: Number, required: true, min: 0 },
      // Explicit allocation of each refund across seller product value and delivery.
      // These are accounting snapshots; the buyer still receives one Paystack refund.
      sellerAllocations: [{
        subOrder: { type: Schema.Types.ObjectId, ref: "SubOrder", required: true },
        seller: { type: Schema.Types.ObjectId, ref: "User" },
        storeName: { type: String, default: "" },
        amount: { type: Number, required: true, min: 0 },
        sellerAmount: { type: Number, default: 0, min: 0 },
        platformFee: { type: Number, default: 0, min: 0 },
        processingFeeDeduction: { type: Number, default: 0, min: 0 },
      }],
      deliveryAmount: { type: Number, default: 0, min: 0 },
      processingFeeAmount: { type: Number, default: 0, min: 0 },
      currency: { type: String, default: "GHS" },
      status: { type: String, enum: ["pending", "processing", "needs_attention", "processed", "failed", "pending_review"], default: "pending" },
      reason: { type: String, default: "", maxlength: 300 },
      adminNote: { type: String, default: "", maxlength: 500 },
      initiatedBy: { type: Schema.Types.ObjectId, ref: "User" },
      initiatedAt: { type: Date, default: Date.now },
      updatedAt: { type: Date, default: Date.now },
      processedAt: Date,
    }],
    itemsTotal: { type: Number, required: true, min: 0 },
    deliveryFee: { type: Number, default: 0, min: 0 },
    grandTotal: { type: Number, required: true, min: 0 },
    payment: {
      provider: String,
      method: String,
      network: { type: String, default: "" },
      momoLast4: { type: String, default: "" },
      status: String,
      reference: String,
      commissionBps: { type: Number, default: 0, min: 0, max: 10000 },
      commissionPolicyVersion: { type: String, default: "" },
      authorizationUrl: { type: String, default: "" },
      accessCode: { type: String, default: "" },
      initializationStatus: { type: String, enum: ["not_started", "initializing", "initialized", "failed"], default: "not_started" },
      initializationStartedAt: Date,
      gatewayTransactionId: { type: String, default: "" },
      channel: { type: String, default: "" },
      refundStatus: { type: String, enum: ["none", "pending_review", "processing", "needs_attention", "partially_refunded", "refunded", "failed"], default: "none" },
      refundReservedAmount: { type: Number, default: 0, min: 0 },
      refundedAmount: { type: Number, default: 0, min: 0 },
      paidAt: Date,
      amount: Number,
      baseAmount: { type: Number, default: 0, min: 0 },
      processingFee: { type: Number, default: 0, min: 0 },
      processingFeeRateBps: { type: Number, default: 0, min: 0, max: 1000 },
      gatewayFee: { type: Number, default: 0, min: 0 },
      currency: { type: String, default: "GHS" },
      cartClearedAt: Date, // idempotency marker; updated atomically with cart cleanup
    },
  },
  { timestamps: true }
);

orderSchema.index({ buyer: 1, idempotencyKey: 1 }, { unique: true });
orderSchema.index({ "payment.reference": 1 }, { unique: true, sparse: true });
orderSchema.index({ buyer: 1, createdAt: -1 });
orderSchema.index({ "payment.status": 1, createdAt: 1 }); // unpaid checkout reconciliation

module.exports = mongoose.models.ShopOrder || mongoose.model("ShopOrder", orderSchema);