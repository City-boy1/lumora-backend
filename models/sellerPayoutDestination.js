const mongoose = require("mongoose");

const sellerPayoutDestinationSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
  method: { type: String, enum: ["bank", "mobile_money"], required: true },
  providerName: { type: String, required: true, trim: true, maxlength: 100 },
  accountNameEncrypted: { type: String, required: true, select: false },
  accountNumberEncrypted: { type: String, required: true, select: false },
  accountLast4: { type: String, required: true },
  status: { type: String, enum: ["pending_verification", "verified", "rejected"], default: "pending_verification", index: true },
  updatedBySellerAt: { type: Date, default: Date.now },
}, { timestamps: true });

module.exports = mongoose.model("SellerPayoutDestination", sellerPayoutDestinationSchema);
