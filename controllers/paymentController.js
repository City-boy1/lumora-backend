const mongoose = require("mongoose");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const Dispute = require("../models/dispute");
const { verifyPayment, verifyWebhookSignature, startPayment, createReference, fetchTransferRecipient } = require("../services/paymentService");
const User = require("../models/user");
const ShoppingCart = require("../models/cart");
const { notifyOrderPlaced } = require("../utils/orderNotify");
const { HttpError, asyncHandler } = require("../utils/validate");

function amountInPesewas(value) {
  return Math.round(Number(value) * 100);
}


async function clearPurchasedCart(order, subOrders) {
  // Webhook, buyer return and scheduled reconciliation can confirm the same charge.
  // Claim cleanup and edit the cart in one transaction so retries cannot remove
  // items the buyer added after the original purchase.
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const claimed = await ShopOrder.findOneAndUpdate(
        { _id: order._id, "payment.cartClearedAt": { $exists: false } },
        { $set: { "payment.cartClearedAt": new Date() } },
        { new: true, session }
      );
      if (!claimed) return;

      const cart = await ShoppingCart.findOne({ user: order.buyer }).session(session);
      if (!cart?.lines?.length) return;

      const remaining = new Map();
      for (const sub of subOrders) for (const item of (sub.items || [])) {
        const key = String(item.product) + ":" + String(item.variant || "");
        remaining.set(key, (remaining.get(key) || 0) + Math.max(0, Number(item.quantity) || 0));
      }

      const lines = [];
      for (const line of cart.lines) {
        const key = String(line.productId) + ":" + String(line.variantId || "");
        const remove = Math.min(Math.max(0, Number(line.quantity) || 0), remaining.get(key) || 0);
        const left = Math.max(0, Number(line.quantity) - remove);
        remaining.set(key, Math.max(0, (remaining.get(key) || 0) - remove));
        if (left > 0) lines.push({ ...line.toObject(), quantity: left });
      }
      cart.lines = lines;
      await cart.save({ session });
    });
  } finally {
    await session.endSession();
  }
}

async function markPaid(reference, verified) {
  if (verified?.status !== "success" || verified?.currency !== "GHS") return null;
  const order = await ShopOrder.findOne({ "payment.reference": reference });
  if (!order) return null;
  if (Number(verified.amount) !== amountInPesewas(order.payment?.amount ?? order.grandTotal)) return null;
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
          orderStatus: "PAID_HELD",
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
  const safeBps = Number.isInteger(commissionBps) && commissionBps >= 0 && commissionBps <= 10000 ? commissionBps : 0;
  const hasProductCommissionSnapshot = !!order.payment?.commissionPolicyVersion;
  const subs = await SubOrder.find({ order: order._id }).select("_id subtotal platformFee sellerAmount payoutStatus receivedAt status").lean();
  for (const sub of subs) {
    const payoutStatus = sub.status === "cancelled" ? "held"
      : sub.status === "delivered" && sub.receivedAt ? "eligible" : "not_ready";
    // New orders carry immutable product-level commission snapshots. Never
    // overwrite those amounts on a webhook retry. Legacy orders without a
    // policy version retain their original order-level commission calculation.
    const set = { payoutStatus };
    if (!hasProductCommissionSnapshot) {
      const platformFee = Math.round((Number(sub.subtotal) * safeBps / 10000) * 100) / 100;
      const sellerAmount = Math.max(0, Math.round((Number(sub.subtotal) - platformFee) * 100) / 100);
      set.platformFee = platformFee;
      set.sellerAmount = sellerAmount;
    }
    await SubOrder.updateOne(
      { _id: sub._id, order: order._id, payoutStatus: { $nin: ["queued", "paid"] } },
      { $set: set }
    );
  }
  await clearPurchasedCart(order, await SubOrder.find({ order: order._id }).select("items").lean());
  const cancelledSubs = subs.filter((sub) => sub.status === "cancelled");
  if (cancelledSubs.length) {
    const { refundCancelledSellerOrder } = require("../services/sellerOrderRefundService");
    for (const sub of cancelledSubs) {
      await refundCancelledSellerOrder(sub._id, { actorRole: "system", reason: "Automatic refund: this seller order was cancelled before fulfilment." });
    }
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
    amount: order.payment?.amount ?? order.grandTotal,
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

// Paystack server-side transfer approval URL. It only approves a transfer that
// exactly matches a locked, admin-initiated LUMORA seller settlement.
exports.transferApproval = async (req, res) => {
  try {
    const body = req.body || {};
    const reference = String(body.reference || "");
    const amount = Number(body.amount);
    const currency = String(body.currency || "").toUpperCase();
    const source = String(body.source || "").toLowerCase();
    const recipientValue = body.recipient && typeof body.recipient === "object" ? body.recipient.id : body.recipient;
    if (!reference || !Number.isSafeInteger(amount) || amount < 1 || currency !== "GHS" || source !== "balance") return res.status(400).json({});

    const sub = await SubOrder.findOne({ payoutTransferReference: reference }).lean();
    if (!sub || sub.disputeLock || sub.refundStatus === "failed" || sub.status !== "delivered" || !sub.receivedAt || !["queued", "paid", "test_completed"].includes(sub.payoutStatus)) return res.status(400).json({});
    const [order, destination, dispute] = await Promise.all([
      ShopOrder.findById(sub.order).select("payment.status refunds").lean(),
      SellerPayoutDestination.findOne({ seller: sub.seller }).select("+paystackRecipientCode +paystackRecipientId").lean(),
      Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund"] } }),
    ]);
    if (!order || order.payment?.status !== "paid" || dispute || sub.refundStatus === "failed" || !destination || destination.status !== "confirmed" || !destination.sellerConfirmedAt) return res.status(400).json({});
    const activeRefund = (order.refunds || []).some((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) && (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id)));
    if (activeRefund) return res.status(400).json({});
    const expectedAmount = Math.round(Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)) * 100);
    if (amount !== expectedAmount || expectedAmount <= 0) return res.status(400).json({});

    let recipientId = String(destination.paystackRecipientId || "");
    if (!recipientId) {
      const recipient = await fetchTransferRecipient(String(destination.paystackRecipientCode || ""));
      recipientId = recipient?.id != null ? String(recipient.id) : "";
      if (!recipientId) return res.status(400).json({});
      await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: { paystackRecipientId: recipientId } });
    }
    if (String(recipientValue || "") !== recipientId) return res.status(400).json({});
    return res.status(200).json({});
  } catch (error) {
    console.error("Paystack transfer approval validation failed:", error.message);
    return res.status(400).json({});
  }
};


// Scheduled reconciliation backstop for missed webhook/browser callbacks.
exports.markPaid = markPaid;
