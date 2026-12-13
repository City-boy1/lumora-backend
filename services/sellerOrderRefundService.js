const crypto = require("crypto");
const mongoose = require("mongoose");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const Dispute = require("../models/dispute");
const Notification = require("../models/notification");
const { createRefund, fetchRefundByReference } = require("./paymentService");
const { buildRefundAllocation } = require("./refundAllocation");

const ACTIVE = ["pending", "processing", "needs_attention", "pending_review"];
const stateOf = (value) => {
  const valueState = String(value || "processing").toLowerCase().replace(/-/g, "_");
  return ["pending", "processing", "needs_attention", "processed", "failed"].includes(valueState) ? valueState : "processing";
};
const apply = (reference, status, data) => require("../controllers/adminPaymentsController").applyRefundEvent(reference, status, data);

async function notifyBoth(order, sub, title, message) {
  try {
    await Notification.insertMany([
      { recipient: order.buyer, type: "general", title, message, link: `/dashboard/orders?order=${order._id}`, isRead: false, relatedOrder: order._id },
      { recipient: sub.seller, type: "general", title, message, link: `/dashboard/sales?sub=${sub._id}`, isRead: false, relatedOrder: order._id },
    ], { ordered: false });
  } catch (error) { console.error("automatic refund notification failed:", error.message); }
}

async function refundSellerAllocation(subOrderId, { actorId = null, actorRole = "system", reason = "Seller order cancelled", amount: requestedAmount = null, allowDisputeResolution = false } = {}) {
  const sub = await SubOrder.findById(subOrderId).lean();
  if (!sub || (sub.status !== "cancelled" && !(allowDisputeResolution && sub.status === "delivered"))) return { skipped: true, reason: "This seller order is not eligible for this refund path." };
  const order = await ShopOrder.findById(sub.order).lean();
  if (!order || order.payment?.status !== "paid" || !order.payment?.reference) return { skipped: true, reason: "Original buyer payment is not confirmed yet." };
  if (!allowDisputeResolution && await Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund"] } })) return { skipped: true, reason: "An open dispute requires an admin decision." };
  if (allowDisputeResolution && !(await Dispute.exists({ subOrder: sub._id, status: { $in: ["resolving_refund", "resolving_split", "resolved_refund"] } }))) return { skipped: true, reason: "A refund decision has not been recorded for this dispute." };
  if (sub.payoutStatus === "paid" || (sub.payoutTransferReference && sub.payoutTransferStatus !== "failed")) return { skipped: true, reason: "A seller payout has already been sent or is still being processed." };

  const active = (order.refunds || []).find((refund) => ACTIVE.includes(refund.status) &&
    (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id)));
  if (active) return { existing: true, reference: active.reference, status: active.status };
  if (allowDisputeResolution && sub.refundStatus === "refunded" && sub.refundReference) {
    const completed = (order.refunds || []).find((refund) => refund.reference === sub.refundReference && refund.status === "processed");
    if (completed) return { existing: true, reference: completed.reference, status: "processed" };
  }

  const activeRefunds = (order.refunds || []).filter((refund) => ACTIVE.includes(refund.status));
  const reserved = activeRefunds.reduce((sum, refund) =>
    sum + (refund.sellerAllocations || []).filter((allocation) => String(allocation.subOrder) === String(sub._id))
      .reduce((inner, allocation) => inner + Number(allocation.amount || 0), 0), 0);
  const reservedProcessingFee = activeRefunds.reduce((sum, refund) =>
    sum + (refund.sellerAllocations || []).filter((allocation) => String(allocation.subOrder) === String(sub._id))
      .reduce((inner, allocation) => inner + Number(allocation.processingFeeDeduction || 0), 0), 0);
  const remaining = Math.round((Number(sub.subtotal || 0) - Number(sub.refundedSubtotal || 0) - reserved) * 100) / 100;
  const feeShare = Number(order.itemsTotal || 0) > 0
    ? Math.round(Number(order.payment?.processingFee || 0) * Number(sub.subtotal || 0) / Number(order.itemsTotal) * 100) / 100
    : 0;
  const alreadyDeductedFee = (order.refunds || []).filter((refund) => refund.status === "processed")
    .reduce((sum, refund) => sum + (refund.sellerAllocations || []).filter((allocation) => String(allocation.subOrder) === String(sub._id))
      .reduce((inner, allocation) => inner + Number(allocation.processingFeeDeduction || 0), 0), 0);
  const remainingFeeShare = Math.max(0, Math.round((feeShare - alreadyDeductedFee - reservedProcessingFee) * 100) / 100);
  const includeSellerFaultFee = !allowDisputeResolution && !!sub.sellerFault && requestedAmount == null;
  const productRefundAmount = requestedAmount == null ? remaining : Math.round(Number(requestedAmount) * 100) / 100;
  const processingFeeAmount = includeSellerFaultFee ? remainingFeeShare : 0;
  const amount = Math.round((productRefundAmount + processingFeeAmount) * 100) / 100;
  if (!Number.isFinite(productRefundAmount) || productRefundAmount <= 0 || productRefundAmount > remaining) return { skipped: true, reason: "Refund amount must be greater than zero and no more than this seller remaining product balance." };
  if (allowDisputeResolution && sub.status !== "delivered") return { skipped: true, reason: "Dispute refunds are available only after delivery." };

  const subs = await SubOrder.find({ order: order._id })
    .select("seller store subtotal sellerAmount platformFee refundedSubtotal refundedSellerAmount refundedPlatformFee").lean();
  const reference = `LUM-AUTO-REF-${String(order._id)}-${crypto.randomBytes(6).toString("hex")}`;
  const record = {
    reference, amount, ...buildRefundAllocation({ order, subs, amount: productRefundAmount, targetSubOrderId: sub._id, processingFeeAmount }),
    currency: "GHS", status: "pending", reason: String(reason).slice(0, 300),
    adminNote: "Automatically initiated after seller cancellation or an approved dispute outcome.",
    initiatedBy: actorId, initiatedByRole: actorRole, initiatedAt: new Date(), updatedAt: new Date(),
  };

  let claimed = null;
  let claimError = null;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const claimedSub = await SubOrder.findOneAndUpdate({
        _id: sub._id, status: sub.status, payoutStatus: { $nin: ["queued", "paid"] }, disputeLock: allowDisputeResolution ? true : { $ne: true },
        payoutTransferStatus: { $in: ["not_started", "failed"] },
        refundStatus: { $in: ["none", "failed"] },
      }, { $set: { refundStatus: "processing", refundReference: reference, refundAmount: amount, payoutStatus: "held" } }, { new: true, session });
      if (!claimedSub) throw new Error("SELLER_FINANCIAL_LOCKED");
      claimed = await ShopOrder.findOneAndUpdate({
        _id: order._id, "payment.status": "paid", "payment.reference": order.payment.reference,
        refunds: { $not: { $elemMatch: { status: { $in: ACTIVE }, "sellerAllocations.subOrder": sub._id } } },
        $expr: { $lte: [
          { $add: [{ $ifNull: ["$payment.refundedAmount", 0] }, { $ifNull: ["$payment.refundReservedAmount", 0] }, amount] },
          { $ifNull: ["$payment.amount", { $add: ["$itemsTotal", { $ifNull: ["$deliveryFee", 0] }] }] },
        ] },
      }, {
        $inc: { "payment.refundReservedAmount": amount },
        $set: { "payment.refundStatus": "processing" },
        $push: { refunds: record },
      }, { new: true, session });
      if (!claimed) throw new Error("REFUND_BALANCE_CHANGED");
    });
  } catch (error) {
    claimError = error;
  } finally {
    await session.endSession();
  }
  if (!claimed) {
    if (claimError?.message === "SELLER_FINANCIAL_LOCKED") return { skipped: true, reason: "This seller order already has a payout or refund action in progress." };
    const latest = await ShopOrder.findById(order._id).lean();
    const duplicate = (latest?.refunds || []).find((refund) => ACTIVE.includes(refund.status) &&
      (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id)));
    if (duplicate) return { existing: true, reference: duplicate.reference, status: duplicate.status };
    return { skipped: true, reason: "Refund balance changed concurrently; no duplicate refund was sent." };
  }
  try {
    const response = await createRefund({
      transaction: String(order.payment.gatewayTransactionId || order.payment.reference),
      amount: Math.round(amount * 100), reference,
      customerNote: "Refund for cancelled seller order " + order.orderNumber,
      merchantNote: "LUMORA automatic cancellation refund " + String(sub._id),
    });
    const status = stateOf(response?.status);
    await apply(reference, status, response);
    if (status !== "processed" && !allowDisputeResolution) {
      await notifyBoth(order, sub, "Refund started", `A refund of GHS ${amount.toFixed(2)} for the ${sub.store?.name || "seller"} order has been submitted. Status: ${status.replace(/_/g, " ")}. Other sellers orders continue normally.`);
    }
    return { initiated: true, reference, status };
  } catch (error) {
    if (Number(error?.statusCode) >= 400 && Number(error?.statusCode) < 500) {
      await apply(reference, "failed");
      await SubOrder.updateOne({ _id: sub._id, refundReference: reference }, { $set: { refundStatus: "failed" } });
      if (!allowDisputeResolution) await notifyBoth(order, sub, "Refund needs attention",
        `Paystack rejected the automatic GHS ${amount.toFixed(2)} refund for order ${order.orderNumber}. The amount remains recorded and needs admin attention; no other seller's funds are affected.`);
      return { initiated: false, reference, status: "failed", reason: error.message };
    }
    try {
      const found = await fetchRefundByReference(reference);
      if (found) {
        const status = stateOf(found.status);
        await apply(reference, status, found);
        return { initiated: true, reconciled: true, reference, status };
      }
    } catch (lookupError) { console.error("automatic refund reconciliation failed:", lookupError.message); }
    await ShopOrder.updateOne({ _id: order._id, "refunds.reference": reference, "refunds.status": "pending" },
      { $set: { "refunds.$.status": "needs_attention", "refunds.$.updatedAt": new Date(), "payment.refundStatus": "needs_attention" } });
    await SubOrder.updateOne({ _id: sub._id, refundReference: reference }, { $set: { refundStatus: "needs_attention" } });
    if (!allowDisputeResolution) await notifyBoth(order, sub, "Refund being checked",
      `LUMORA submitted the GHS ${amount.toFixed(2)} refund for order ${order.orderNumber}, but Paystack's response is not confirmed yet. The amount is reserved and will not be sent twice. Other seller orders continue normally.`);
    return { initiated: false, needsReview: true, reference, status: "needs_attention" };
  }
}

module.exports = { refundSellerAllocation, refundCancelledSellerOrder: refundSellerAllocation };
