const SubOrder = require("../models/subOrder");
const ShopOrder = require("../models/shopOrder");
const Dispute = require("../models/dispute");
const { verifyPayment } = require("../services/paymentService");
const { cancelSubOrder } = require("../services/cancelService");
const { REQUEST_AUTO_APPROVE_HOURS, AUTO_CANCEL_HOURS } = require("../utils/cancelReasons");
const { notifyCancelRequestAnswered, notifyAutoCancelled } = require("../utils/cancelNotify");

const HOUR = 60 * 60 * 1000;
const EVERY_MS = 10 * 60 * 1000;
const BATCH = 100;

let timer = null;
let running = false;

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
    if (sub) await notifyCancelRequestAnswered({ order: await orderFor(sub), sub, outcome: "auto_approved" });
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
    if (sub) await notifyAutoCancelled({ order: await orderFor(sub), sub });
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
  }).select("_id payment.reference payment.initializationStatus").sort({ createdAt: 1 }).limit(BATCH).lean();

  for (const order of candidates) {
    let verified;
    let definitelyUnpaid = false;
    try {
      verified = await verifyPayment(order.payment.reference);
      definitelyUnpaid = ["failed", "abandoned"].includes(String(verified?.status || "").toLowerCase());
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
      .select("payment.status payment.refundStatus")
      .lean();
    if (order?.payment?.status !== "paid") continue;
    if (!["none", "failed"].includes(order.payment?.refundStatus || "none")) continue;
    if (await Dispute.exists({ subOrder: sub._id, status: "open" })) continue;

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
          payoutStatus: "eligible",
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

    // Recheck after the atomic acceptance. If a dispute raced with this job,
    // keep the seller allocation held for review rather than eligible.
    if (accepted && await Dispute.exists({ subOrder: sub._id, status: "open" })) {
      await SubOrder.updateOne(
        { _id: sub._id, payoutStatus: "eligible", receivedBy: "system" },
        { $set: { payoutStatus: "held" } }
      );
    }
  }
}

// Safe to run on several servers at once: every step is an atomic update,
// so only the run that wins an order cancels it and sends its notifications.
async function runOrderJobs() {
  if (running) return;
  running = true;
  try {
    await autoApproveRequests();
    await autoCancelStale();
    await expireUnpaidCheckouts();
    await autoAcceptDelivered();
  } catch (e) {
    console.error("order jobs failed:", e.message);
  } finally {
    running = false;
  }
}

function start() {
  if (timer || process.env.RUN_JOBS === "false") return;
  setTimeout(runOrderJobs, 30 * 1000); // first run shortly after start
  timer = setInterval(runOrderJobs, EVERY_MS);
  timer.unref?.();
}

module.exports = { start, runOrderJobs };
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
      .select("payment.status payment.refundStatus")
      .lean();
    if (order?.payment?.status !== "paid") continue;
    if (!["none", "failed"].includes(order.payment?.refundStatus || "none")) continue;
    if (await Dispute.exists({ subOrder: sub._id, status: "open" })) continue;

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
          payoutStatus: "eligible",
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

    // Recheck after the atomic acceptance. If a dispute raced with this job,
    // keep the seller allocation held for review rather than eligible.
    if (accepted && await Dispute.exists({ subOrder: sub._id, status: "open" })) {
      await SubOrder.updateOne(
        { _id: sub._id, payoutStatus: "eligible", receivedBy: "system" },
        { $set: { payoutStatus: "held" } }
      );
    }
  }
}

// Safe to run on several servers at once: every step is an atomic update,
// so only the run that wins an order cancels it and sends its notifications.
async function runOrderJobs() {
  if (running) return;
  running = true;
  try {
    await autoApproveRequests();
    await autoCancelStale();
    await autoAcceptDelivered();
  } catch (e) {
    console.error("order jobs failed:", e.message);
  } finally {
    running = false;
  }
}

function start() {
  if (timer || process.env.RUN_JOBS === "false") return;
  setTimeout(runOrderJobs, 30 * 1000); // first run shortly after start
  timer = setInterval(runOrderJobs, EVERY_MS);
  timer.unref?.();
}

module.exports = { start, runOrderJobs };