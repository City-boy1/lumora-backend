const mongoose = require("mongoose");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const { verifyPayment, verifyWebhookSignature, startPayment, createReference } = require("../services/paymentService");
const User = require("../models/user");
const { notifyOrderPlaced } = require("../utils/orderNotify");
const { HttpError, asyncHandler } = require("../utils/validate");

function amountInPesewas(value) {
  return Math.round(Number(value) * 100);
}

async function markPaid(reference, verified) {
  if (verified?.status !== "success" || verified?.currency !== "GHS") return null;
  const order = await ShopOrder.findOne({ "payment.reference": reference });
  if (!order) return null;
  if (Number(verified.amount) !== amountInPesewas(order.grandTotal)) return null;
  if (String(verified.reference) !== String(order.payment.reference)) return null;

  let current = order;
  let updated = null;

  // A buyer may finish a Paystack checkout after the order was cancelled.
  // Record the real successful charge anyway; the all-cancelled check below
  // flags it for refund review instead of silently losing the payment.
  if (["pending", "cancelled"].includes(order.payment?.status)) {
    updated = await ShopOrder.findOneAndUpdate(
      { _id: order._id, "payment.status": { $in: ["pending", "cancelled"] } },
      {
        $set: {
          "payment.status": "paid",
          "payment.paidAt": verified.paid_at ? new Date(verified.paid_at) : new Date(),
          "payment.gatewayTransactionId": String(verified.id || ""),
          "payment.channel": verified.channel || "",
          "payment.initializationStatus": "initialized",
        },
      },
      { new: true }
    );
    current = updated || await ShopOrder.findById(order._id);
  }

  // Re-run these idempotent calculations even on webhook retries. This recovers
  // if a previous process stopped after marking the order paid but before saving
  // every seller's payable amount.
  if (current?.payment?.status !== "paid") return null;

  const commissionBps = Number(order.payment?.commissionBps ?? 0);
  const safeBps = Number.isInteger(commissionBps) && commissionBps >= 0 && commissionBps <= 5000 ? commissionBps : 0;
  const subs = await SubOrder.find({ order: order._id }).select("_id subtotal payoutStatus receivedAt status").lean();
  const hasCancelledSubs = subs.some((sub) => sub.status === "cancelled");
  if (hasCancelledSubs) {
    await ShopOrder.updateOne(
      { _id: order._id, "payment.status": "paid" },
      { $set: { "payment.refundStatus": "pending_review" } }
    );
  }

  for (const sub of subs) {
    const platformFee = Math.round((Number(sub.subtotal) * safeBps / 10000) * 100) / 100;
    const sellerAmount = Math.max(0, Math.round((Number(sub.subtotal) - platformFee) * 100) / 100);

    // Webhooks and buyer verification can run more than once. Recalculate the
    // money snapshot, but NEVER roll an already queued or paid payout backwards.
    // A refund review or cancelled seller order must remain held.
    const payoutStatus = ["queued", "paid"].includes(sub.payoutStatus)
      ? sub.payoutStatus
      : sub.status !== "cancelled" &&
        sub.status === "delivered" &&
        sub.receivedAt &&
        ["none", "failed", "partially_refunded"].includes(current.payment?.refundStatus || "none")
        ? "eligible"
        : "held";

    await SubOrder.updateOne(
      { _id: sub._id, order: order._id, payoutStatus: { $nin: ["queued", "paid"] } },
      { $set: { sellerAmount, platformFee, payoutStatus } }
    );
  }
  if (updated && subs.some((sub) => sub.status !== "cancelled")) {
    const freshSubs = await SubOrder.find({ order: order._id, status: { $ne: "cancelled" } }).lean();
    await notifyOrderPlaced({ order: current, subOrders: freshSubs, buyerId: order.buyer });
    const { notifyFinance } = require("../utils/financeNotify");
    for (const sub of freshSubs) await notifyFinance({ subOrderId: sub._id, stage: "payment_confirmed" });
  }
  return current;
}

exports.initializeForBuyer = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new HttpError(400, "Invalid order.");
  const order = await ShopOrder.findOne({ _id: id, buyer: req.user.id });
  if (!order) throw new HttpError(404, "Order not found.");
  if (order.payment?.status === "paid") return res.status(200).json({ paymentStatus: "paid", authorizationUrl: "" });
  if (order.payment?.status === "cancelled") {
    throw new HttpError(409, "This order was cancelled. If you already completed payment, contact support so the payment can be checked.");
  }
  if (order.payment?.provider !== "paystack" || !order.payment?.reference) {
    throw new HttpError(409, "This order has no valid Paystack payment reference.");
  }
  if (order.payment?.authorizationUrl) {
    return res.status(200).json({ paymentStatus: "pending", authorizationUrl: order.payment.authorizationUrl });
  }

  // A previous request may have reached Paystack even if LUMORA timed out.
  // Verify the old reference before creating a fresh one; never blindly retry
  // an ambiguous transaction and risk duplicate charges.
  if (order.payment?.initializationStatus === "failed") {
    try {
      const previous = await verifyPayment(order.payment.reference);
      if (previous?.status === "success") {
        await markPaid(order.payment.reference, previous);
        return res.status(200).json({ paymentStatus: "paid", authorizationUrl: "" });
      }
      if (previous?.status === "pending" || previous?.status === "ongoing") {
        throw new HttpError(409, "A payment request may already be active. Check your phone or Paystack before trying again.");
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.statusCode !== 404) throw new HttpError(503, "We could not safely check the previous payment. Please contact support before trying again.");
    }
    const freshReference = createReference(order._id);
    await ShopOrder.updateOne(
      { _id: order._id, buyer: req.user.id, "payment.status": "pending", "payment.initializationStatus": "failed" },
      { $set: { "payment.reference": freshReference, "payment.initializationStatus": "not_started" } }
    );
    order.payment.reference = freshReference;
  }

  const buyer = await User.findById(req.user.id).select("email").lean();
  if (!buyer?.email) throw new HttpError(400, "Your account needs a valid email before checkout.");
  const frontendUrl = (process.env.CLIENT_URL || process.env.CLIENT_ORIGIN || "http://localhost:5173").split(",")[0].replace(/\/+$/, "");
  const checkout = await startPayment({
    reference: order.payment.reference,
    amount: order.grandTotal,
    email: buyer.email,
    callbackUrl: `${frontendUrl}/orders/${order._id}/confirmation`,
    method: order.payment.method,
  });
  await ShopOrder.updateOne(
    { _id: order._id, buyer: req.user.id, "payment.status": "pending", "payment.authorizationUrl": "" },
    { $set: {
      "payment.authorizationUrl": checkout.authorizationUrl,
      "payment.accessCode": checkout.accessCode,
      "payment.initializationStatus": "initialized",
    } }
  );
  const fresh = await ShopOrder.findById(order._id).select("payment").lean();
  return res.status(200).json({
    paymentStatus: fresh?.payment?.status || "pending",
    authorizationUrl: fresh?.payment?.authorizationUrl || checkout.authorizationUrl,
  });
});

exports.verifyForBuyer = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const reference = typeof req.query.reference === "string" ? req.query.reference : "";
  if (!mongoose.isValidObjectId(id) || !reference) throw new HttpError(400, "Invalid payment verification request.");

  const order = await ShopOrder.findOne({ _id: id, buyer: req.user.id });
  if (!order) throw new HttpError(404, "Order not found.");
  if (order.payment?.reference !== reference) throw new HttpError(400, "Payment reference does not match this order.");
  if (order.payment?.status === "paid") return res.status(200).json({ ok: true, paymentStatus: "paid" });

  const verified = await verifyPayment(reference);
  const paid = await markPaid(reference, verified);
  if (!paid) {
    return res.status(409).json({ ok: false, paymentStatus: verified?.status || "pending", message: "Paystack has not confirmed this payment yet." });
  }
  return res.status(200).json({ ok: true, paymentStatus: "paid" });
});

exports.paystackWebhook = asyncHandler(async (req, res) => {
  const raw = req.body;
  if (!Buffer.isBuffer(raw) || !verifyWebhookSignature(raw, req.headers)) return res.sendStatus(401);

  let event;
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    return res.sendStatus(400);
  }

  if (["transfer.success", "transfer.failed", "transfer.reversed"].includes(event?.event)) {
    const reference = event.data?.reference;
    if (typeof reference !== "string" || !/^lumora-[a-z0-9_-]{16,45}$/.test(reference)) return res.sendStatus(200);
    const { reconcileSellerPayoutByReference } = require("../services/sellerPayoutTransferService");
    const result = await reconcileSellerPayoutByReference(reference);
    if (!result.reconciled) return res.sendStatus(500);
    return res.sendStatus(200);
  }

  const refundEvents = {
    "refund.pending": "pending",
    "refund.processing": "processing",
    "refund.needs-attention": "needs_attention",
    "refund.failed": "failed",
    "refund.processed": "processed",
  };
  if (refundEvents[event?.event]) {
    const transactionReference = event.data?.transaction_reference;
    const refundReferenceFromEvent = event.data?.refund_reference;
    const amountMinor = Number(event.data?.amount);
    const currency = String(event.data?.currency || "").toUpperCase();
    let refundReference = null;
    let matchedOrder = null;

    // Prefer Paystack's refund reference when supplied. It is null for some
    // early events, so fall back to the original transaction + exact amount.
    if (typeof refundReferenceFromEvent === "string" && refundReferenceFromEvent.trim()) {
      matchedOrder = await ShopOrder.findOne({
        "payment.reference": transactionReference,
        "refunds.reference": refundReferenceFromEvent,
      });
      const exact = matchedOrder?.refunds?.find((item) => item.reference === refundReferenceFromEvent);
      if (exact && Math.round(Number(exact.amount) * 100) === amountMinor) refundReference = exact.reference;
    }

    if (!refundReference && typeof transactionReference === "string" &&
        Number.isSafeInteger(amountMinor) && amountMinor > 0) {
      matchedOrder = await ShopOrder.findOne({ "payment.reference": transactionReference });
      const candidates = matchedOrder?.refunds?.filter((item) =>
        Math.round(Number(item.amount) * 100) === amountMinor
      ) || [];
      if (candidates.length === 1) refundReference = candidates[0].reference;
    }

    // Do not apply an event for the wrong currency or a different payment.
    if (!refundReference || (currency && currency !== "GHS")) return res.sendStatus(500);
    const adminPayments = require("./adminPaymentsController");
    await adminPayments.applyRefundEvent(refundReference, refundEvents[event.event], event.data);
    return res.sendStatus(200);
  }

  // Acknowledge unrelated events. Paystack retries non-200 responses.
  if (event?.event !== "charge.success" || !event?.data?.reference) return res.sendStatus(200);

  // Verify against Paystack's API before changing order/payment state.
  const verified = await verifyPayment(String(event.data.reference));
  if (verified?.status === "success") await markPaid(String(event.data.reference), verified);
  return res.sendStatus(200);
});
