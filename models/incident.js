const mongoose = require("mongoose");
const { Schema } = mongoose;
const eventSchema = new Schema({ at: { type: Date, default: Date.now }, message: { type: String, maxlength: 500, default: "" }, requestId: { type: String, maxlength: 100, default: "" } }, { _id: false });
const schema = new Schema({
  fingerprint: { type: String, required: true, unique: true, maxlength: 180 },
  type: { type: String, required: true, maxlength: 50 }, title: { type: String, required: true, maxlength: 180 }, description: { type: String, default: "", maxlength: 1200 },
  severity: { type: String, enum: ["warning", "critical"], default: "warning" },
  source: { type: String, enum: ["api", "database", "jobs", "payments", "security", "system", "monitor"], default: "system" },
  status: { type: String, enum: ["open", "acknowledged", "investigating", "resolved"], default: "open" },
  occurrences: { type: Number, default: 1, min: 1 }, firstSeenAt: { type: Date, default: Date.now }, lastSeenAt: { type: Date, default: Date.now }, lastAlertAt: { type: Date, default: null },
  details: { type: Schema.Types.Mixed, default: {} }, events: { type: [eventSchema], default: [] },
  assignedTo: { type: Schema.Types.ObjectId, ref: "User", default: null }, acknowledgedAt: { type: Date, default: null }, resolvedAt: { type: Date, default: null }, resolvedBy: { type: Schema.Types.ObjectId, ref: "User", default: null }, resolutionNote: { type: String, default: "", maxlength: 1200 }, expiresAt: { type: Date, default: null },
}, { timestamps: true });
schema.index({ status: 1, severity: 1, lastSeenAt: -1 });
schema.index({ source: 1, lastSeenAt: -1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
module.exports = mongoose.models.Incident || mongoose.model("Incident", schema);
