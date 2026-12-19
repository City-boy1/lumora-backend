const SubOrder = require("../models/subOrder");
const ShopOrder = require("../models/shopOrder");
const Dispute = require("../models/dispute");
const { verifyPayment } = require("../services/paymentService");
const { logAudit } = require("../utils/audit");
const { cancelSubOrder } = require("../services/cancelService");
const { REQUEST_AUTO_APPROVE_HOURS, AUTO_CANCEL_HOURS } = require("../utils/cancelReasons");
const { notifyCancelRequestAnswered, notifyAutoCancelled } = require("../utils/cancelNotify");
const { notifyReceiptAutoAccepted } = require("../utils/orderNotify");

const HOUR = 60 * 60 * 1000;
const EVERY_MS = 10 * 60 * 1000;
const BATCH = 100;

let timer = null;
let running = false;
let lastStartedAt = null;
let lastFinishedAt = null;
let lastSuccessAt = null;
const jobFailures = {};

const orderFor = async (sub) =>
  (await ShopOrder.findById(sub.order).select("orderNumber").lean()) || { _id: sub.order, orderNumber: "" };

// Buyer asked to cancel a confirmed order and the seller never answered
async function autoApproveRequests() {
  const cutoff = new Date(Date.now() - REQUEST_AUTO_APPROVE_HOURS * HOUR);
  const due = await SubOrder.find({
    status: "confirmed",
    "cancelRequest.status": "pending",
    "cancelRequest.requestedAt": { $lte: cutoff },
  }).select("_id order cancelRequest").limit(BATCH).lean();

  for (const d of due) {
    const sub = await cancelSubOrder({
      filter: { _id: d._id, status: "confirmed", "cancelRequest.status": "pending" },
      role: "system",
      actorId: null,
      reason: `${d.cancelRequest.reason || "Cancelled at the buyer's request"} (approved automatically: the seller did not answer in ${REQUEST_AUTO_APPROVE_HOURS} hours)`,
      sellerFault: false,
      extraSet: { "cancelRequest.status": "auto_approved", "cancelRequest.respondedAt": new Date() },
    });
    if (sub) {
      const order = await orderFor(sub);
      await notifyCancelRequestAnswered({ order, sub, outcome: "auto_approved" });
      await logAudit(null, { action: "seller_cancel_request_auto_approved", source: "system", targetType: "sub_order", targetId: sub._id, targetLabel: order?.orderNumber || String(sub.order), reason: "Seller did not respond within the cancellation response window." });
    }
  }
}

// Seller never confirmed a placed order
async function autoCancelStale() {
  const cutoff = new Date(Date.now() - AUTO_CANCEL_HOURS * HOUR);

  // Orders are created before Paystack checkout. Never auto-cancel an unpaid
  // order merely because the seller cannot see or act on it yet. Start with a
  // bounded set of old sub-orders, then check only their parent orders.
  const candidates = await SubOrder.find({ status: "placed", createdAt: { $lte: cutoff } })
    .select("_id order").limit(BATCH).lean();
  if (!candidates.length) return;

  const paidOrders = await ShopOrder.find({
    _id: { $in: candidates.map((sub) => sub.order) },
    "payment.status": "paid",
  }).select("_id").lean();
  const paidOrderIds = new Set(paidOrders.map((order) => String(order._id)));

  for (const d of candidates) {
    if (!paidOrderIds.has(String(d.order))) continue;
    const sub = await cancelSubOrder({
      filter: { _id: d._id, status: "placed" },
      role: "system",
      actorId: null,
      reason: `The seller did not confirm this order within ${AUTO_CANCEL_HOURS} hours`,
      sellerFault: true,
    });
    if (sub) {
      const order = await orderFor(sub);
      await notifyAutoCancelled({ order, sub });
      await logAudit(null, { action: "seller_order_auto_cancelled", source: "system", targetType: "sub_order", targetId: sub._id, targetLabel: order?.orderNumber || String(sub.order), reason: `Seller did not confirm the order within ${AUTO_CANCEL_HOURS} hours.` });
    }
  }
}

// Release inventory for abandoned unpaid checkouts after 30 minutes.
// A reservation is released only after Paystack verification returns a final
// failed/abandoned status, or confirms that the reference does not exist.
// Pending/ongoing/unknown responses and network errors are never treated as unpaid.
async function expireUnpaidCheckouts() {
  const cutoff = new Date(Date.now() - 30 * 60 * 1000);
  const candidates = await ShopOrder.find({
    "payment.status": "pending",
    createdAt: { $lte: cutoff },
    "payment.reference": { $type: "string", $ne: "" },
  }).select("_id orderNumber buyer payment.reference payment.initializationStatus").sort({ createdAt: 1 }).limit(BATCH).lean();

  for (const order of candidates) {
    let verified;
    let definitelyUnpaid = false;
    try {
      verified = await verifyPayment(order.payment.reference);
      const providerStatus = String(verified?.status || "").toLowerCase();
      if (providerStatus === "success") {
        const { markPaid } = require("../controllers/paymentController");
        await markPaid(order.payment.reference, verified);
        continue;
      }
      definitelyUnpaid = ["failed", "abandoned"].includes(providerStatus);
    } catch (error) {
      // A 404 means Paystack has no transaction for this reference. Other
      // errors are ambiguous, so keep stock reserved and let the next run retry.
      if (Number(error?.statusCode) === 404) definitelyUnpaid = true;
      else continue;
    }
    if (!definitelyUnpaid) continue;

    const subs = await SubOrder.find({ order: order._id, status: { $ne: "cancelled" } })
      .select("_id status").lean();
    for (const sub of subs) {
      await cancelSubOrder({
        filter: { _id: sub._id, order: order._id, status: sub.status },
        role: "system",
        actorId: null,
        reason: "Checkout expired after 30 minutes without a successful Paystack payment; reserved stock was released.",
        sellerFault: false,
      });
    }
    // Close the parent payment session too. The buyer must not be offered the
    // old hosted link again after stock was released. A genuinely late Paystack
    // success is still accepted by markPaid() and routed into refund handling.
    const remaining = await SubOrder.countDocuments({ order: order._id, status: { $ne: "cancelled" } });
    if (remaining === 0) {
      const closed = await ShopOrder.updateOne(
        { _id: order._id, "payment.status": { $in: ["pending", "cancelled"] } },
        { $set: { "payment.status": "cancelled", "payment.initializationStatus": "failed", orderStatus: "CANCELLED" } }
      );
      if (closed.modifiedCount) await logAudit(null, { action: "checkout_expired", actorId: order.buyer, actorRole: "buyer", source: "system", targetType: "order", targetId: order._id, targetLabel: order.orderNumber || String(order._id), meta: { reason: "Paystack confirmed failed or abandoned checkout; reserved stock released." } });
    }
  }
}

// Automatically accept delivery after the buyer's seven-day review window.
// This only makes the seller allocation eligible in LUMORA's ledger; it never
// initiates a Paystack transfer or represents escrow.
async function autoAcceptDelivered() {
  const cutoff = new Date(Date.now() - 7 * 24 * HOUR);
  const candidates = await SubOrder.find({
    status: "delivered",
    receivedAt: null,
    deliveredAt: { $lte: cutoff },
  }).select("_id order seller deliveredAt").sort({ deliveredAt: 1 }).limit(BATCH).lean();

  for (const sub of candidates) {
    const order = await ShopOrder.findById(sub.order)
      .select("payment.status refunds")
      .lean();
    if (order?.payment?.status !== "paid") continue;
    if (await Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund", "resolving_split"] } })) continue;

    const activeRefundForThisSeller = (order.refunds || []).some((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) && (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id)));
    const now = new Date();
    const accepted = await SubOrder.findOneAndUpdate(
      {
        _id: sub._id,
        order: sub.order,
        status: "delivered",
        receivedAt: null,
        deliveredAt: { $lte: cutoff },
        payoutStatus: { $nin: ["queued", "paid"] },
      },
      {
        $set: {
          receivedAt: now,
          receivedBy: "system",
          autoReceivedAt: now,
          payoutStatus: activeRefundForThisSeller ? "held" : "eligible",
        },
        $push: {
          timeline: {
            status: "received",
            at: now,
            note: "Automatically accepted after the seven-day buyer review period.",
          },
        },
      },
      { returnDocument: "after" }
    ).lean();

    if (accepted) await logAudit(null, { action: "buyer_order_auto_received", actorId: accepted.buyer, actorRole: "buyer", source: "system", targetType: "sub_order", targetId: accepted._id, targetLabel: String(accepted.order), meta: { payoutStatus: accepted.payoutStatus, acceptedAfterDays: 7 } });

    if (accepted?.launchPromoApplied) {
      try {
        const { completeSellerLaunchOrder } = require("../services/sellerLaunchPromotion");
        await completeSellerLaunchOrder(accepted.seller, accepted.order, accepted.launchPromoDiscount);
      } catch (error) {
        console.error("founding seller promotion auto-accept completion failed:", error.message);
      }
    }

    // Recheck after the atomic acceptance. If a dispute raced with this job,
    // keep the seller allocation held for review rather than eligible.
    if (accepted && await Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund", "resolving_split"] } })) {
      await SubOrder.updateOne(
        { _id: sub._id, payoutStatus: "eligible", receivedBy: "system" },
        { $set: { payoutStatus: "held" } }
      );
    } else if (accepted) {
      const parent = await orderFor(sub);
      await notifyReceiptAutoAccepted({ order: parent, sub: accepted });
      try {
        const { executeSellerPayout } = require("../services/sellerPayoutTransferService");
        await executeSellerPayout({ orderId: sub.order, subOrderId: accepted._id });
      } catch (error) {
        console.error("automatic payout after auto-accept failed:", error.message);
      }
    }
  }
}

// Registered-auto payouts are retried/reconciled in the background. This is
// necessary because Paystack balance availability can lag behind buyer acceptance.
async function runPayoutAutomation() {
  const { PAYOUT_MODES, getPayoutMode } = require("../services/payoutMode");
  if (getPayoutMode() !== PAYOUT_MODES.REGISTERED_AUTO || !/^sk_(test|live)_/.test(process.env.PAYSTACK_SECRET_KEY || "")) return;
  const { initiateEligibleSellerPayout, retryFailedSellerPayout, reconcileSellerPayout } = require("../services/sellerPayoutTransferService");
  const candidates = await SubOrder.find({
    status: "delivered",
    receivedAt: { $ne: null },
    disputeLock: { $ne: true },
    payoutStatus: { $in: ["eligible", "queued", "held"] },
    payoutTransferStatus: { $in: ["not_started", "failed", "initiating", "processing", "needs_review", "awaiting_approval"] },
  }).sort({ receivedAt: 1 }).limit(BATCH).select("_id payoutTransferStatus").lean();

  for (const sub of candidates) {
    try {
      if (sub.payoutTransferStatus === "not_started") await initiateEligibleSellerPayout(sub._id);
      else if (sub.payoutTransferStatus === "failed") await retryFailedSellerPayout(sub._id);
      else await reconcileSellerPayout(sub._id);
    } catch (error) {
      console.error("automatic seller payout reconciliation failed:", String(sub._id), error.message);
    }
  }
}

// Safe to run on several servers at once: every step is an atomic update,
// so only the run that wins an order cancels it and sends its notifications.
async function runOrderJobs() {
  if (running) return;
  running = true;
  lastStartedAt = new Date();
  let cycleFailed = false;
  try {
    // Isolate job failures: one broken queue must not prevent unrelated
    // payment reconciliation, expiry, delivery acceptance or payout recovery.
    const tasks = [
      ["auto-approve cancellation requests", autoApproveRequests],
      ["auto-cancel stale seller orders", autoCancelStale],
      ["expire/reconcile unpaid checkouts", expireUnpaidCheckouts],
      ["auto-accept delivered orders", autoAcceptDelivered],
      ["seller payout automation", runPayoutAutomation],
    ];
    for (const [label, task] of tasks) {
      try { await task(); delete jobFailures[label]; require("../services/incidentService").resolveIncidentFingerprint(`job:${label}`, "The background job completed successfully on a later run."); }
      catch (error) {
        cycleFailed = true;
        jobFailures[label] = { at: new Date(), message: String(error.message || "Job failed").slice(0, 300) };
        console.error(`order job failed (${label}):`, error.message);
        require("../services/incidentService").createIncident({ fingerprint: `job:${label}`, type: "background_job_failed", title: `Background job failed: ${label}`, description: String(error.message || "Background job failed").slice(0, 500), severity: "critical", source: "jobs", details: { job: label } });
      }
    }
  } finally {
    lastFinishedAt = new Date();
    if (!cycleFailed) lastSuccessAt = lastFinishedAt;
    running = false;
  }
}

function getJobHealth() {
  return { enabled: process.env.RUN_JOBS !== "false", running, lastStartedAt, lastFinishedAt, lastSuccessAt, failures: jobFailures };
}

function start() {
  if (timer || process.env.RUN_JOBS === "false") return;
  setTimeout(runOrderJobs, 30 * 1000); // first run shortly after start
  timer = setInterval(runOrderJobs, EVERY_MS);
  timer.unref?.();
}

module.exports = { start, runOrderJobs, getJobHealth };
