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
const { gatewayFeeFromPesewas } = require("../services/paystackFee");
const { expectedTransferAmountPesewas } = require("../services/payoutTransferApproval");
const { logAudit } = require("../utils/audit");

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

      const { subtractPurchasedCartLines } = require("../utils/cartCleanup");
      cart.lines = subtractPurchasedCartLines(
        cart.lines.map((line) => line.toObject()),
        subOrders
      );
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
  const actualGatewayFee = gatewayFeeFromPesewas(verified.fees);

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
          ...(actualGatewayFee !== null ? { "payment.gatewayFee": actualGatewayFee } : {}),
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

  // Store Paystack's verified fee (pesewas -> GHS), not just Lumora's estimate.
  // This is safe to repeat on webhook, buyer-return and scheduled reconciliation.
  if (actualGatewayFee !== null) {
    await ShopOrder.updateOne(
      { _id: order._id, "payment.reference": reference, "payment.status": "paid" },
      { $set: { "payment.gatewayFee": actualGatewayFee } }
    );
  }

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
  if (updated) {
    await logAudit(null, { action: "payment_confirmed", actorId: order.buyer, actorRole: "buyer", source: "system", targetType: "order", targetId: order._id, targetLabel: order.orderNumber, meta: { channel: verified.channel || "", sellerCount: subs.length, gatewayFee: actualGatewayFee } });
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

  const initState = order.payment?.initializationStatus || "not_started";
  const initStartedAt = order.payment?.initializationStartedAt ? new Date(order.payment.initializationStartedAt).getTime() : 0;
  const staleInitialization = initState === "initializing" && (!initStartedAt || Date.now() - initStartedAt >= 60_000);
  if (initState === "initializing" && !staleInitialization) {
    throw new HttpError(409, "Paystack checkout setup is already in progress. Wait a moment and refresh this page before trying again.");
  }

  // A timeout or process restart can happen after Paystack creates the transaction
  // but before its checkout URL is saved. Verify the old reference before creating
  // another one. Only final failed/abandoned states (or a confirmed 404) permit retry.
  if (initState === "failed" || staleInitialization || initState === "initialized") {
    const oldReference = order.payment.reference;
    let previous = null;
    try {
      previous = await verifyPayment(oldReference);
    } catch (error) {
      if (Number(error?.statusCode) !== 404) {
        throw new HttpError(503, "We could not safely check the previous Paystack attempt. Please wait and try again; do not make another payment.");
      }
    }
    const providerStatus = String(previous?.status || "").toLowerCase();
    if (providerStatus === "success") {
      const paid = await markPaid(oldReference, previous);
      if (!paid) throw new HttpError(409, "Paystack reported a payment, but its amount or currency did not match this order. Contact support before retrying.");
      return res.status(200).json({ paymentStatus: "paid", authorizationUrl: "" });
    }
    if (previous && !["failed", "abandoned"].includes(providerStatus)) {
      throw new HttpError(409, "Paystack still reports this payment attempt as " + (providerStatus || "unknown") + ". Do not start another payment. Refresh or contact support if the checkout page is no longer open.");
    }

    const freshReference = createReference(order._id);
    const replaced = await ShopOrder.findOneAndUpdate(
      {
        _id: order._id,
        buyer: req.user.id,
        "payment.status": "pending",
        "payment.reference": oldReference,
        "payment.initializationStatus": initState,
      },
      { $set: {
        "payment.reference": freshReference,
        "payment.initializationStatus": "not_started",
        "payment.initializationStartedAt": null,
        "payment.authorizationUrl": "",
        "payment.accessCode": "",
      } },
      { new: true }
    );
    if (!replaced) {
      const latest = await ShopOrder.findOne({ _id: order._id, buyer: req.user.id }).select("payment").lean();
      if (latest?.payment?.status === "paid") return res.status(200).json({ paymentStatus: "paid", authorizationUrl: "" });
      if (latest?.payment?.authorizationUrl) return res.status(200).json({ paymentStatus: "pending", authorizationUrl: latest.payment.authorizationUrl });
      throw new HttpError(409, "The payment attempt changed while it was being checked. Refresh the order before trying again.");
    }
    order.payment.reference = freshReference;
    order.payment.initializationStatus = "not_started";
  }

  const buyer = await User.findById(req.user.id).select("email").lean();
  if (!buyer?.email) throw new HttpError(400, "Your account needs a valid email before checkout.");
  const frontendUrl = (process.env.CLIENT_URL || process.env.CLIENT_ORIGIN || "http://localhost:5173").split(",")[0].replace(/\/+$/, "");
  const reference = order.payment.reference;

  // Atomic claim prevents two browser tabs/retries from initializing the same order concurrently.
  const claimed = await ShopOrder.findOneAndUpdate(
    {
      _id: order._id,
      buyer: req.user.id,
      "payment.status": "pending",
      "payment.reference": reference,
      "payment.initializationStatus": "not_started",
      "payment.authorizationUrl": "",
    },
    { $set: { "payment.initializationStatus": "initializing", "payment.initializationStartedAt": new Date() } },
    { new: true }
  );
  if (!claimed) {
    const latest = await ShopOrder.findOne({ _id: order._id, buyer: req.user.id }).select("payment").lean();
    if (latest?.payment?.status === "paid") return res.status(200).json({ paymentStatus: "paid", authorizationUrl: "" });
    if (latest?.payment?.authorizationUrl) return res.status(200).json({ paymentStatus: "pending", authorizationUrl: latest.payment.authorizationUrl });
    throw new HttpError(409, "Paystack checkout setup is already in progress. Wait a moment and refresh this page.");
  }

  let checkout;
  try {
    checkout = await startPayment({
      reference,
      amount: order.payment?.amount ?? order.grandTotal,
      email: buyer.email,
      callbackUrl: frontendUrl + "/orders/" + order._id + "/confirmation",
      method: order.payment.method,
    });
  } catch (error) {
    // Keep a recoverable state. The next attempt verifies this exact reference
    // instead of blindly posting another initialization request.
    await ShopOrder.updateOne(
      { _id: order._id, buyer: req.user.id, "payment.reference": reference, "payment.initializationStatus": "initializing" },
      { $set: { "payment.initializationStatus": "failed" } }
    );
    throw error;
  }

  if (String(checkout.reference) !== String(reference)) {
    await ShopOrder.updateOne(
      { _id: order._id, buyer: req.user.id, "payment.reference": reference, "payment.initializationStatus": "initializing" },
      { $set: { "payment.initializationStatus": "failed" } }
    );
    throw new HttpError(502, "Paystack returned a different payment reference. The attempt needs reconciliation before retrying.");
  }

  const saved = await ShopOrder.findOneAndUpdate(
    { _id: order._id, buyer: req.user.id, "payment.status": "pending", "payment.reference": reference, "payment.initializationStatus": "initializing" },
    { $set: {
      "payment.authorizationUrl": checkout.authorizationUrl,
      "payment.accessCode": checkout.accessCode,
      "payment.initializationStatus": "initialized",
      "payment.initializationStartedAt": null,
    } },
    { new: true }
  ).select("payment").lean();
  if (!saved) {
    const latest = await ShopOrder.findOne({ _id: order._id, buyer: req.user.id }).select("payment").lean();
    if (latest?.payment?.status === "paid") return res.status(200).json({ paymentStatus: "paid", authorizationUrl: "" });
    if (latest?.payment?.authorizationUrl) return res.status(200).json({ paymentStatus: "pending", authorizationUrl: latest.payment.authorizationUrl });
    throw new HttpError(409, "Paystack created the checkout, but Lumora could not save its link. Refresh this order so the existing reference can be reconciled safely.");
  }
  return res.status(200).json({
    paymentStatus: saved.payment?.status || "pending",
    authorizationUrl: saved.payment?.authorizationUrl || checkout.authorizationUrl,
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
    const providerStatus = String(verified?.status || "").toLowerCase();
    if (["failed", "abandoned"].includes(providerStatus)) {
      await logAudit(req, { action: "payment_failed", actorId: req.user.id, actorRole: "buyer", source: "system", targetType: "order", targetId: order._id, targetLabel: order.orderNumber, severity: "warning", meta: { providerStatus } });
    }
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
    const expectedAmount = expectedTransferAmountPesewas(sub);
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
