const mongoose = require("mongoose");
const { createIncident, resolveIncidentFingerprint } = require("../services/incidentService");
const CHECK_MS = 5 * 60 * 1000;
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
let timer = null;
let running = false;
async function runMonitoringChecks() {
  if (running) return;
  running = true;
  try {
    const dbOk = mongoose.connection.readyState === 1;
    if (!dbOk) {
      await createIncident({ fingerprint: "monitor:database:disconnected", type: "database_unavailable", title: "Database connection unavailable", description: "The application cannot currently confirm a healthy MongoDB connection.", severity: "critical", source: "database", details: { readyState: mongoose.connection.readyState } });
      return;
    }
    await resolveIncidentFingerprint("monitor:database:disconnected", "MongoDB connection is healthy again.");
    if (process.env.RUN_JOBS !== "false") {
      const jobs = require("./orderJobs").getJobHealth();
      const last = jobs.lastSuccessAt ? new Date(jobs.lastSuccessAt).getTime() : 0;
      const stale = !last ? process.uptime() > 30 * 60 : Date.now() - last > 25 * 60 * 1000;
      if (stale) await createIncident({ fingerprint: "monitor:order-jobs:stale", type: "background_jobs_stale", title: "Background order jobs are not completing", description: "No successful order-job cycle has completed within the expected monitoring window.", severity: "critical", source: "jobs", details: { lastStartedAt: jobs.lastStartedAt, lastFinishedAt: jobs.lastFinishedAt, lastSuccessAt: jobs.lastSuccessAt } });
      else await resolveIncidentFingerprint("monitor:order-jobs:stale", "Background order jobs have completed successfully again.");
    }
    // Read-only financial consistency checks. These alerts never mutate payments or orders.
    const paidMismatchFilter = { "payment.status": "paid", orderStatus: { $in: ["PENDING_PAYMENT", "CANCELLED"] } };
    const paidMismatchCount = await ShopOrder.countDocuments(paidMismatchFilter);
    if (paidMismatchCount) {
      const rows = await ShopOrder.find(paidMismatchFilter).select("_id orderNumber").limit(5).lean();
      await createIncident({ fingerprint: "monitor:payments:paid-order-state-mismatch", type: "payment_order_state_mismatch", title: "Paid payments have an inconsistent order state", description: `${paidMismatchCount} paid order(s) are still marked pending payment or cancelled. Verify the Paystack transaction and order state before taking action.`, severity: "critical", source: "payments", details: { count: paidMismatchCount, sampleOrderNumbers: rows.map((row) => row.orderNumber || String(row._id)) } });
    } else await resolveIncidentFingerprint("monitor:payments:paid-order-state-mismatch", "No paid orders remain in a pending or cancelled order state.");

    const stalePaymentFilter = { "payment.status": "pending", createdAt: { $lte: new Date(Date.now() - 60 * 60 * 1000) }, "payment.reference": { $type: "string", $ne: "" } };
    const stalePaymentCount = await ShopOrder.countDocuments(stalePaymentFilter);
    if (stalePaymentCount) {
      const rows = await ShopOrder.find(stalePaymentFilter).select("_id orderNumber").sort({ createdAt: 1 }).limit(5).lean();
      await createIncident({ fingerprint: "monitor:payments:stale-pending", type: "payment_pending_too_long", title: "Checkout payments are awaiting final confirmation", description: `${stalePaymentCount} checkout payment(s) have remained pending for more than 60 minutes. Paystack reconciliation may still finish; do not manually mark these as failed without provider verification.`, severity: "warning", source: "payments", details: { count: stalePaymentCount, sampleOrderNumbers: rows.map((row) => row.orderNumber || String(row._id)) } });
    } else await resolveIncidentFingerprint("monitor:payments:stale-pending", "No checkout payments are overdue for final confirmation.");

    const refundFilter = { $or: [{ "payment.refundStatus": { $in: ["needs_attention", "pending_review"] } }, { "refunds.status": { $in: ["needs_attention", "pending_review"] } }] };
    const refundCount = (await ShopOrder.countDocuments(refundFilter)) + (await SubOrder.countDocuments({ refundStatus: "needs_attention" }));
    if (refundCount) await createIncident({ fingerprint: "monitor:finance:refunds-needing-attention", type: "refunds_need_attention", title: "Refunds need administrator attention", description: `${refundCount} order(s) have a refund requiring review or reconciliation.`, severity: "critical", source: "payments", details: { count: refundCount } });
    else await resolveIncidentFingerprint("monitor:finance:refunds-needing-attention", "No order-level refunds are currently flagged as needing attention.");

    const payoutFilter = { payoutTransferStatus: "needs_review" };
    const payoutCount = await SubOrder.countDocuments(payoutFilter);
    if (payoutCount) await createIncident({ fingerprint: "monitor:finance:payouts-needing-review", type: "payouts_need_review", title: "Seller payouts need reconciliation", description: `${payoutCount} seller payout(s) have an uncertain provider outcome and require reconciliation.`, severity: "critical", source: "payments", details: { count: payoutCount } });
    else await resolveIncidentFingerprint("monitor:finance:payouts-needing-review", "No seller payouts are currently flagged for manual review.");

    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    const thresholdMb = Number(process.env.MEMORY_ALERT_MB || 420);
    if (Number.isFinite(thresholdMb) && thresholdMb > 0 && rssMb >= thresholdMb) await createIncident({ fingerprint: "monitor:memory:high", type: "memory_pressure", title: "Backend memory usage is high", description: `Backend resident memory is approximately ${Math.round(rssMb)} MB.`, severity: rssMb >= thresholdMb * 1.15 ? "critical" : "warning", source: "monitor", details: { rssMb: Math.round(rssMb), thresholdMb } });
    else await resolveIncidentFingerprint("monitor:memory:high", "Backend memory usage is back below the alert threshold.");
  } catch (error) {
    console.error("Monitoring check failed:", error.message);
    await createIncident({ fingerprint: "monitor:checks:failed", type: "monitoring_check_failed", title: "System monitoring check failed", description: String(error.message || "Monitoring check failed").slice(0, 500), severity: "warning", source: "monitor" });
  } finally { running = false; }
}
function start() {
  if (timer) return;
  const first = setTimeout(runMonitoringChecks, 60 * 1000); first.unref?.();
  timer = setInterval(runMonitoringChecks, CHECK_MS); timer.unref?.();
}
module.exports = { start, runMonitoringChecks };
