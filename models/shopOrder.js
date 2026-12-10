const mongoose = require("mongoose");
const { Schema } = mongoose;

const orderSchema = new Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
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
      commissionBps: { type: Number, default: 0, min: 0, max: 5000 },
      authorizationUrl: { type: String, default: "" },
      accessCode: { type: String, default: "" },
      initializationStatus: { type: String, enum: ["not_started", "initialized", "failed"], default: "not_started" },
      gatewayTransactionId: { type: String, default: "" },
      channel: { type: String, default: "" },
      refundStatus: { type: String, enum: ["none", "pending_review", "processing", "refunded", "failed"], default: "none" },
      paidAt: Date,
      amount: Number,
      currency: { type: String, default: "GHS" },
    },
  },
  { timestamps: true }
);

orderSchema.index({ buyer: 1, idempotencyKey: 1 }, { unique: true });
orderSchema.index({ "payment.reference": 1 }, { unique: true, sparse: true });
orderSchema.index({ buyer: 1, createdAt: -1 });

module.exports = mongoose.models.ShopOrder || mongoose.model("ShopOrder", orderSchema);