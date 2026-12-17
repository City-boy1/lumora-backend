const mongoose = require("mongoose");

const campaignSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  slotsUsed: { type: Number, required: true, default: 0, min: 0, max: 50 },
}, { versionKey: false });

module.exports = mongoose.models.LaunchPromotionCampaign || mongoose.model("LaunchPromotionCampaign", campaignSchema);
