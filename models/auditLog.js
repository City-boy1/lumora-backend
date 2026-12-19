const mongoose = require("mongoose");
const { Schema } = mongoose;

const auditLogSchema = new Schema(
  {
    actor: { type: Schema.Types.ObjectId, ref: "User", default: null },
    actorName: { type: String, default: "" }, // snapshot, so renames never rewrite history
    actorRole: { type: String, default: "system", maxlength: 20 },
    source: { type: String, default: "admin", maxlength: 20 },
    severity: { type: String, default: "info", enum: ["info", "warning", "critical"] },
    requestId: { type: String, default: "", maxlength: 100 },
    userAgent: { type: String, default: "", maxlength: 300 },
    action: { type: String, required: true, maxlength: 60 },
    targetType: { type: String, default: "", maxlength: 30 },
    targetId: { type: String, default: "", maxlength: 40 },
    targetLabel: { type: String, default: "", maxlength: 160 }, // e.g. store name, order number
    reason: { type: String, default: "", maxlength: 500 },
    meta: { type: Schema.Types.Mixed, default: {} },
    retentionClass: { type: String, enum: ["protected_5y", "standard_2y"], default: "standard_2y" },
    expiresAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
auditLogSchema.index({ action: 1, createdAt: -1 });
auditLogSchema.index({ actor: 1, createdAt: -1 });
auditLogSchema.index({ source: 1, createdAt: -1 });
auditLogSchema.index({ targetType: 1, targetId: 1, createdAt: -1 });
auditLogSchema.index({ action: "text", actorName: "text", targetLabel: "text", targetId: "text", reason: "text" });

module.exports = mongoose.models.AuditLog || mongoose.model("AuditLog", auditLogSchema);