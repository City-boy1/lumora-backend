const AuditLog = require("../models/auditLog");
const { getAuditRetention } = require("./retention");
const User = require("../models/user");

const AUDIT_AREAS = {
  security: ["login_success", "login_failed", "logout", "password_changed", "password_reset", "account_created"],
  sellers: ["seller_suspended", "seller_reinstated", "seller_order_status_updated", "seller_cancel_request_responded", "seller_dispute_replied", "seller_store_visibility_changed"],
  disputes: ["dispute_resolved", "dispute_split_staged", "dispute_split_resolved", "buyer_problem_reported", "dispute_refund_failed"],
  orders: ["buyer_order_created", "buyer_order_cancelled", "buyer_order_cancel_requested", "buyer_order_received", "buyer_order_auto_received", "checkout_expired", "seller_cancel_request_auto_approved", "seller_order_auto_cancelled", "order_cancelled_by_admin"],
  products: ["product_approved", "product_rejected", "seller_product_created", "seller_product_updated", "seller_product_deleted", "review_created", "review_updated", "review_deleted"],
  categories: ["category_created", "category_updated", "category_deleted"],
  accounts: ["deletion_approved", "deletion_declined", "profile_updated", "account_deletion_requested", "account_deletion_cancelled"],
  stores: ["store_created", "store_updated", "payout_destination_saved", "payout_destination_deleted"],
  system: ["incident_acknowledged", "incident_investigating", "incident_resolved", "incident_open", "incident_auto_resolved", "incident_reopened"],
  finance: ["payment_confirmed", "payment_failed", "payment_reconciliation_failed", "buyer_payment_reconciled", "buyer_payment_reconciled_unpaid", "refund_marked_for_review", "refund_initiated", "refund_needs_attention", "refund_retry_submitted", "refund_request_rejected", "refund_reconciled_with_paystack", "manual_refund_recorded", "seller_payout_queued", "seller_payout_paid", "seller_payout_initiated", "seller_payout_retry", "seller_payout_returned_to_eligible", "seller_payout_details_confirmed", "seller_payout_otp_finalized", "seller_payout_destination_approved", "seller_payout_destination_rejected", "seller_payout_destination_provider_verified", "seller_payout_recipient_registered", "seller_payout_recipient_reconciled", "seller_payout_destination_reviewed"],
};

const REDACT_KEY = /password|token|secret|authorization|cookie|account.?number|phone|email|address|avatar|image|evidence|bank.?details/i;
function safeMeta(value, depth = 0) {
  if (depth > 4) return "[truncated]";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value && value._bsontype === "ObjectId") return String(value);
  if (Array.isArray(value)) return value.slice(0, 30).map((v) => safeMeta(v, depth + 1));
  if (!value || typeof value !== "object") return typeof value === "string" ? value.slice(0, 500) : value;
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, REDACT_KEY.test(key) ? "[redacted]" : safeMeta(item, depth + 1)]));
}

// Best effort: audit persistence must never turn a successful business action into a failed request.
async function logAudit(req, { action, targetType = "", targetId = "", targetLabel = "", reason = "", meta = {}, actorId, actorName, actorRole, source, severity = "info" }) {
  try {
    const id = actorId || req?.user?.id || req?.user?._id || null;
    const actor = id && !actorName ? await User.findById(id).select("name").lean() : null;
    const retention = getAuditRetention({ source: source || (req?.user?.role === "admin" ? "admin" : id ? "user" : "system"), severity, action });
    await AuditLog.create({
      actor: id,
      actorName: String(actorName || actor?.name || (id ? "User" : "System")).slice(0, 100),
      actorRole: String(actorRole || req?.user?.role || (id ? "user" : "system")).slice(0, 20),
      source: String(source || (req?.user?.role === "admin" ? "admin" : id ? "user" : "system")).slice(0, 20),
      severity,
      requestId: String(req?.id || req?.headers?.["x-request-id"] || "").slice(0, 100),
      userAgent: String(req?.get?.("user-agent") || req?.headers?.["user-agent"] || "").slice(0, 300),
      action,
      targetType: String(targetType || "").slice(0, 30),
      targetId: String(targetId || "").slice(0, 40),
      targetLabel: String(targetLabel || "").slice(0, 160),
      reason: String(reason || "").slice(0, 500),
      meta: safeMeta(meta),
      retentionClass: retention.retentionClass,
      expiresAt: retention.expiresAt,
    });
    if (severity === "warning" || severity === "critical") {
      const { createIncident } = require("../services/incidentService");
      const area = Object.keys(AUDIT_AREAS).find((key) => AUDIT_AREAS[key].includes(action)) || "system";
      void createIncident({
        fingerprint: `${source || "system"}:${action}:${targetType}:${targetId || targetLabel || "general"}`,
        type: action, title: action.replace(/_/g, " "), description: reason || `A ${severity} event was recorded in ${area}.`,
        severity, source: source === "security" ? "security" : area === "finance" ? "payments" : "system",
        requestId: req?.id || "", details: { targetType, targetId, area, metadata: safeMeta(meta) },
      });
    }
  } catch (e) {
    console.error("audit log failed:", e.message);
  }
}
module.exports = { logAudit, AUDIT_AREAS, safeMeta };
