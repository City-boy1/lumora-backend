const mongoose = require("mongoose");
const { createIncident, resolveIncidentFingerprint } = require("../services/incidentService");
const CHECK_MS = 15 * 60 * 1000;
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
let timer = null;
let running = false;

async function runMonitoringChecks() {
  if (running) return;
  running = true;
  try {
    if (mongoose.connection.readyState !== 1) {
      await createIncident({ fingerprint: "monitor:database:disconnected", type: "database_unavailable", title: "Database connection unavailable", description: "The application cannot currently confirm a healthy MongoDB connection.", severity: "critical", source: "database" });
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

    // Read-only checks stop at the first matching document instead of counting entire collections.
    const paidMismatchFilter = { "payment.status": "paid", orderStatus: { $in: ["PENDING_PAYMENT", "CANCELLED"] } };
    const paidMismatch = await ShopOrder.findOne(paidMismatchFilter).select("_id orderNumber").lean();
    if (paidMismatch) await createIncident({ fingerprint: "monitor:payments:paid-order-state-mismatch", type: "payment_order_state_mismatch", title: "Paid payments have an inconsistent order state", description: "At least one paid order is still marked pending payment or cancelled. Verify the Paystack transaction and order state before taking action.", severity: "critical", source: "payments", details: { sampleOrderNumber: paidMismatch.orderNumber || String(paidMismatch._id) } });
    else await resolveIncidentFingerprint("monitor:payments:paid-order-state-mismatch", "No paid orders remain in a pending or cancelled order state.");

    const stalePaymentFilter = { "payment.status": "pending", createdAt: { $lte: new Date(Date.now() - 60 * 60 * 1000) }, "payment.reference": { $type: "string", $ne: "" } };
    const stalePayment = await ShopOrder.findOne(stalePaymentFilter).select("_id orderNumber").sort({ createdAt: 1 }).lean();
    if (stalePayment) await createIncident({ fingerprint: "monitor:payments:stale-pending", type: "payment_pending_too_long", title: "Checkout payment is awaiting final confirmation", description: "At least one checkout payment has remained pending for more than 60 minutes. Paystack reconciliation may still finish; do not manually mark it failed without provider verification.", severity: "warning", source: "payments", details: { sampleOrderNumber: stalePayment.orderNumber || String(stalePayment._id) } });
    else await resolveIncidentFingerprint("monitor:payments:stale-pending", "No checkout payments are overdue for final confirmation.");

    const refundFilter = { $or: [{ "payment.refundStatus": { $in: ["needs_attention", "pending_review"] } }, { "refunds.status": { $in: ["needs_attention", "pending_review"] } }] };
    const [orderRefund, subOrderRefund] = await Promise.all([ShopOrder.exists(refundFilter), SubOrder.exists({ refundStatus: "needs_attention" })]);
    if (orderRefund || subOrderRefund) await createIncident({ fingerprint: "monitor:finance:refunds-needing-attention", type: "refunds_need_attention", title: "Refunds need administrator attention", description: "At least one refund requires review or reconciliation.", severity: "critical", source: "payments" });
    else await resolveIncidentFingerprint("monitor:finance:refunds-needing-attention", "No refunds are currently flagged as needing attention.");

    const payoutNeedsReview = await SubOrder.exists({ payoutTransferStatus: "needs_review" });
    if (payoutNeedsReview) await createIncident({ fingerprint: "monitor:finance:payouts-needing-review", type: "payouts_need_review", title: "Seller payouts need reconciliation", description: "At least one seller payout has an uncertain provider outcome and requires reconciliation.", severity: "critical", source: "payments" });
    else await resolveIncidentFingerprint("monitor:finance:payouts-needing-review", "No seller payouts are currently flagged for manual review.");
  } catch (error) {
    console.error("Monitoring check failed:", error.message);
    await createIncident({ fingerprint: "monitor:checks:failed", type: "monitoring_check_failed", title: "System monitoring check failed", description: String(error.message || "Monitoring check failed").slice(0, 500), severity: "warning", source: "monitor" });
  } finally { running = false; }
}

function start() {
  if (timer) return;
  const first = setTimeout(runMonitoringChecks, 60 * 1000);
  first.unref?.();
  timer = setInterval(runMonitoringChecks, CHECK_MS);
  timer.unref?.();
}

module.exports = { start, runMonitoringChecks, CHECK_MS };
