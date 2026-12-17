const mongoose = require("mongoose");

const sellerLaunchPromotionSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
  campaignKey: { type: String, required: true, index: true },
  enrolledAt: { type: Date, required: true, default: Date.now },
  status: { type: String, enum: ["active", "exhausted"], default: "active", index: true },
  completedOrders: { type: Number, default: 0, min: 0, max: 5 },
  reservedOrders: [{ type: mongoose.Schema.Types.ObjectId, ref: "ShopOrder" }],
  completedOrderIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "ShopOrder" }],
  totalDiscount: { type: Number, default: 0, min: 0 },
}, { timestamps: true });

sellerLaunchPromotionSchema.index({ seller: 1 }, { unique: true });
sellerLaunchPromotionSchema.index({ campaignKey: 1, status: 1 });

module.exports = mongoose.models.SellerLaunchPromotion || mongoose.model("SellerLaunchPromotion", sellerLaunchPromotionSchema);
