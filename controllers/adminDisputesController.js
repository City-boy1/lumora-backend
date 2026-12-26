const mongoose = require("mongoose");
const Dispute = require("../models/dispute");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const User = require("../models/user");
const Notification = require("../models/notification");
const { logAudit } = require("../utils/audit");
const { HttpError, asyncHandler } = require("../utils/validate");
const { refundSellerAllocation } = require("../services/sellerOrderRefundService");
const { calculateDisputeRefund } = require("../services/disputeSplit");

const STATUSES = ["open", "resolving_refund", "resolving_split", "resolved_refund", "resolved_split", "resolved_no_action", "closed"];
const RESOLUTIONS = ["resolved_refund", "resolved_no_action", "closed"];
const PAGE_SIZE = 20;

async function refreshParentDisputeStatus(orderId) {
  const order = await ShopOrder.findById(orderId).select("payment.status").lean();
  if (!order) return;
  const active = await Dispute.exists({ order: orderId, status: { $in: ["open", "resolving_refund", "resolving_split"] } });
  let orderStatus = "PAID_HELD";
  if (order.payment?.status === "refunded") orderStatus = "REFUNDED";
  else if (active) orderStatus = "DISPUTED";
  else if (await Dispute.exists({ order: orderId, status: { $in: ["resolved_refund", "resolved_split", "resolved_no_action"] } })) orderStatus = "DISPUTE_RESOLVED";
  await ShopOrder.updateOne({ _id: orderId }, { $set: { orderStatus } });
}



const OUTCOME_TEXT = {
  resolved_refund: "was flagged for refund review",
  resolved_no_action: "was reviewed and no action was taken",
  closed: "was closed",
};

// GET /api/admin/disputes?status&page
exports.listDisputes = asyncHandler(async (req, res) => {
  const filter = {};
  if (req.query.status !== undefined && req.query.status !== "") {
    if (typeof req.query.status !== "string" || !STATUSES.includes(req.query.status)) {
      throw new HttpError(400, "Invalid status");
    }
    filter.status = req.query.status;
  }

  const rawPage = parseInt(req.query.page, 10);
  const page = Math.min(Math.max(Number.isFinite(rawPage) ? rawPage : 1, 1), 1000);

  const [rows, total] = await Promise.all([
    Dispute.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .lean(),
    Dispute.countDocuments(filter),
  ]);

  const userIds = [...new Set(rows.flatMap((d) => [d.buyer, d.seller]).filter(Boolean).map(String))];
  const subIds = [...new Set(rows.map((d) => String(d.subOrder)))];
  const orderIds = [...new Set(rows.map((d) => String(d.order)))];
  const [users, subOrders, orders] = await Promise.all([
    User.find({ _id: { $in: userIds } }).select("name email").lean(),
    SubOrder.find({ _id: { $in: subIds } }).select("subtotal refundedSubtotal sellerAmount refundedSellerAmount payoutStatus status receivedAt refundStatus refundReference").lean(),
    ShopOrder.find({ _id: { $in: orderIds } }).select("refunds payment.status").lean(),
  ]);
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const subById = new Map(subOrders.map((sub) => [String(sub._id), sub]));
  const orderById = new Map(orders.map((order) => [String(order._id), order]));

  const disputes = rows.map((d) => {
    const buyer = byId.get(String(d.buyer));
    const seller = byId.get(String(d.seller));
    const sub = subById.get(String(d.subOrder));
    const parent = orderById.get(String(d.order));
    const reserved = (parent?.refunds || []).filter((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status))
      .reduce((sum, refund) => sum + (refund.sellerAllocations || []).filter((allocation) => String(allocation.subOrder) === String(d.subOrder))
        .reduce((inner, allocation) => inner + Number(allocation.amount || 0), 0), 0);
    return {
      _id: d._id,
      orderNumber: d.orderNumber,
      order: d.order,
      subOrder: sub ? {
        _id: sub._id,
        subtotal: Number(sub.subtotal || 0),
        refundedSubtotal: Number(sub.refundedSubtotal || 0),
        refundableAmount: Math.max(0, Math.round((Number(sub.subtotal || 0) - Number(sub.refundedSubtotal || 0) - reserved) * 100) / 100),
        sellerAmount: Number(sub.sellerAmount || 0),
        refundedSellerAmount: Number(sub.refundedSellerAmount || 0),
        payoutStatus: sub.payoutStatus,
        orderStatus: sub.status,
        receivedAt: sub.receivedAt || null,
        paymentStatus: parent?.payment?.status || "unknown",
        refundStatus: sub.refundStatus || "none",
        refundReference: sub.refundReference || "",
      } : { _id: d.subOrder },
      reason: d.reason,
      message: d.message,
      images: d.images || [],
      status: d.status,
      adminNote: d.adminNote || "",
      sellerReply: d.sellerReply && d.sellerReply.message ? { message: d.sellerReply.message, repliedAt: d.sellerReply.repliedAt } : null,
      buyer: { name: buyer?.name || "Unknown", email: buyer?.email || "" },
      seller: { name: seller?.name || "Unknown", email: seller?.email || "" },
      store: { _id: d.store?._id, name: d.store?.name || "Unknown store" },
      resolvedAt: d.resolvedAt || null,
      resolution: d.resolution || null,
      createdAt: d.createdAt,
    };
  });
  res.json({ disputes, total, pages: Math.max(Math.ceil(total / PAGE_SIZE), 1) });
});

// PATCH /api/admin/disputes/:id  { status, adminNote }
exports.resolveDispute = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new HttpError(400, "Invalid dispute id");
  const status = req.body?.status;
  const note = req.body?.adminNote;
  if (typeof status !== "string" || !RESOLUTIONS.includes(status)) throw new HttpError(400, "Choose an outcome");
  if (typeof note !== "string" || note.trim().length < 3 || note.trim().length > 500) throw new HttpError(400, "Add a note of 3 to 500 characters");
  const returnRequired = req.body?.returnRequired === true;
  const returnDirection = returnRequired ? req.body?.returnDirection : "none";
  const returnNote = typeof req.body?.returnNote === "string" ? req.body.returnNote.trim().slice(0, 500) : "";
  if (returnRequired && !["buyer_to_seller", "seller_to_buyer"].includes(returnDirection)) throw new HttpError(400, "Choose who must return the product.");

  const current = await Dispute.findOne({ _id: id, status: { $in: ["open", "resolving_refund", "resolved_refund"] } }).lean();
  if (!current) {
    const exists = await Dispute.exists({ _id: id });
    if (!exists) throw new HttpError(404, "Dispute not found");
    throw new HttpError(409, "This dispute has already been resolved");
  }
  const sub = await SubOrder.findById(current.subOrder).lean();
  const order = await ShopOrder.findById(current.order).lean();
  if (!sub || !order) throw new HttpError(404, "The seller order or payment record could not be found");

  if (current.status === "resolved_refund" && !(status === "resolved_refund" && sub.refundStatus === "failed")) throw new HttpError(409, "This dispute is already resolved. Only a failed buyer refund can be retried here.");
  if (status !== "resolved_refund" && current.status !== "open") throw new HttpError(409, "This dispute is already being resolved. Refresh and review its status.");

  let refundAmount = 0;
  let remainingRefundable = 0;
  if (status === "resolved_refund") {
    if (order.payment?.status !== "paid" || sub.status !== "delivered") throw new HttpError(409, "A dispute refund requires a paid and delivered seller order.");
    if (["resolving_refund", "resolved_refund"].includes(current.status) && Number(current.resolution?.refundAmount) > 0) {
      // Resume the exact amount already durably staged; do not calculate against
      // the refund reservation created by the first attempt.
      refundAmount = Number(current.resolution.refundAmount);
      remainingRefundable = current.resolution.outcome === "refund_full" ? refundAmount : refundAmount + 0.01;
    } else {
      refundAmount = Number(req.body?.refundAmount);
      const reserved = (order.refunds || []).filter((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status))
        .reduce((sum, refund) => sum + (refund.sellerAllocations || []).filter((allocation) => String(allocation.subOrder) === String(sub._id)).reduce((inner, allocation) => inner + Number(allocation.amount || 0), 0), 0);
      const remaining = Math.max(0, Number(sub.subtotal || 0) - Number(sub.refundedSubtotal || 0) - reserved);
      remainingRefundable = remaining;
      if (!Number.isFinite(refundAmount) || refundAmount <= 0 || !Number.isInteger(refundAmount * 100) || refundAmount > remaining) throw new HttpError(400, "Enter a refund amount with up to two decimal places within this seller order remaining balance.");
    }
  }

  if (status === "resolved_refund") {
    // Persist the decision-in-progress before contacting Paystack. If this request
    // crashes or times out, a retry resumes the same seller allocation rather
    // than leaving a falsely resolved dispute or creating a second refund.
    const staged = await Dispute.findOneAndUpdate(
      { _id: id, status: { $in: ["open", "resolving_refund", "resolved_refund"] } },
      { $set: {
        status: "resolving_refund",
        adminNote: note.trim(),
        ...(current.status === "open" ? { resolution: {
          outcome: refundAmount >= remainingRefundable ? "refund_full" : "refund_partial",
          refundAmount, returnRequired, returnDirection: returnRequired ? returnDirection : "none",
          returnNote, decidedAt: new Date(),
        } } : {}),
      } },
      { returnDocument: "after" }
    ).lean();
    if (!staged) throw new HttpError(409, "This dispute changed while the refund decision was being prepared. Refresh and review it.");
    await SubOrder.updateOne({ _id: sub._id }, { $set: { disputeLock: true, payoutStatus: "held" } });

    const refund = await refundSellerAllocation(sub._id, {
      amount: refundAmount, allowDisputeResolution: true, actorId: req.user.id,
      actorRole: "admin", reason: note.trim(),
    });

    // A definite rejection or an eligibility conflict is not a completed
    // resolution. Keep the dispute open so an admin can correct and retry.
    if (refund.skipped || (refund.status === "failed" && !refund.existing)) {
      await Dispute.updateOne(
        { _id: id, status: "resolving_refund" },
        { $set: { status: "open" }, $unset: { resolution: 1 } }
      );
      await logAudit(req, {
        action: "dispute_refund_failed", targetType: "dispute", targetId: id,
        targetLabel: `Order ${current.orderNumber}`, reason: refund.reason || "Paystack rejected the refund.",
        meta: { refundReference: refund.reference || "", refundStatus: refund.status || "failed" },
      });
      try {
        const failureText = `The requested buyer refund of GHS ${refundAmount.toFixed(2)} could not be submitted to Paystack. The dispute remains open for review.`;
        await Notification.insertMany([
          { recipient: current.buyer, type: "general", title: "Refund needs attention", message: failureText, link: `/dashboard/orders?order=${current.order}`, isRead: false, relatedOrder: current.order },
          { recipient: current.seller, type: "general", title: "Dispute refund needs attention", message: failureText + " Your seller balance remains on hold.", link: `/dashboard/sales?sub=${current.subOrder}`, isRead: false, relatedOrder: current.order },
        ]);
      } catch (err) { console.error("dispute refund failure notification failed:", err.message); }
      throw new HttpError(409, refund.reason || "Paystack did not accept the refund. The dispute remains open.");
    }

    // initiated / existing / needsReview all mean a durable refund record and
    // reserved seller allocation now exist. The refund itself remains pending
    // until Paystack confirms it through reconciliation or webhook processing.
    const dispute = await Dispute.findOneAndUpdate(
      { _id: id, status: "resolving_refund" },
      { $set: { status: "resolved_refund", resolvedBy: req.user.id, resolvedAt: new Date() } },
      { returnDocument: "after" }
    ).lean();
    if (!dispute) throw new HttpError(409, "The refund is recorded, but the dispute status needs reconciliation. Refresh before retrying.");
    await SubOrder.updateOne({ _id: sub._id, disputeLock: true }, { $set: { disputeLock: false, payoutStatus: "held" } });

    await logAudit(req, {
      action: "dispute_resolved", targetType: "dispute", targetId: dispute._id,
      targetLabel: `Order ${dispute.orderNumber}`, reason: dispute.adminNote,
      meta: { outcome: status, refundAmount, refundReference: refund.reference || "" },
    });
    try {
      const refundState = refund.status || (refund.needsReview ? "needs attention" : "processing");
      const outcomeText = `was approved for a buyer refund of GHS ${refundAmount.toFixed(2)} (Paystack status: ${String(refundState).replace(/_/g, " ")})`;
      await Notification.insertMany([
        { recipient: dispute.buyer, type: "general", title: "Your reported problem was reviewed", message: `Your report on order ${dispute.orderNumber} ${outcomeText}. Note from our team: ${dispute.adminNote}`, link: `/dashboard/orders?order=${dispute.order}`, isRead: false, relatedOrder: dispute.order },
        { recipient: dispute.seller, type: "general", title: "A dispute on your order was reviewed", message: `The dispute on order ${dispute.orderNumber} ${outcomeText}. The affected seller balance remains held until the refund is confirmed. Note from our team: ${dispute.adminNote}`, link: `/dashboard/sales?sub=${dispute.subOrder}`, isRead: false, relatedOrder: dispute.order },
      ]);
    } catch (err) { console.error("dispute notification failed:", err.message); }
    await refreshParentDisputeStatus(dispute.order);
    return res.json({
      dispute: { _id: dispute._id, status: dispute.status, adminNote: dispute.adminNote, resolvedAt: dispute.resolvedAt },
      refund,
    });
  }

  const dispute = await Dispute.findOneAndUpdate({ _id: id, status: "open" },
    { $set: {
      status, adminNote: note.trim(), resolvedBy: req.user.id, resolvedAt: new Date(),
      resolution: {
        outcome: status === "resolved_refund" ? (refundAmount >= remainingRefundable ? "refund_full" : "refund_partial") : status === "resolved_no_action" ? "seller_paid" : "closed",
        refundAmount, returnRequired, returnDirection: returnRequired ? returnDirection : "none", returnNote, decidedAt: new Date(),
      },
    } },
    { returnDocument: "after" }).lean();
  if (!dispute) throw new HttpError(409, "This dispute was resolved by another admin. Refresh and review the latest status.");

  let refund = null;
  if (status === "resolved_refund") {
    try {
      refund = await refundSellerAllocation(sub._id, { amount: refundAmount, allowDisputeResolution: true, actorId: req.user.id, actorRole: "admin", reason: note.trim() });
      if (refund.skipped) {
        // The financial action did not start. Re-open the dispute so an admin
        // can correct the issue and make a fresh decision; never leave a
        // "resolved" dispute with no refund record.
        await Dispute.updateOne(
          { _id: dispute._id, status: "resolved_refund", "resolution.decidedAt": dispute.resolution.decidedAt },
          { $set: { status: "open", resolvedBy: null, resolvedAt: null, resolution: { outcome: "", refundAmount: 0, returnRequired: false, returnDirection: "none", returnNote: "", decidedAt: null } } }
        );
        throw new HttpError(409, refund.reason || "The refund could not be prepared. The dispute has been reopened.");
      }
    } catch (error) {
      if (!(error instanceof HttpError)) {
        await Dispute.updateOne(
          { _id: dispute._id, status: "resolved_refund", "resolution.decidedAt": dispute.resolution.decidedAt },
          { $set: { status: "open", resolvedBy: null, resolvedAt: null, resolution: { outcome: "", refundAmount: 0, returnRequired: false, returnDirection: "none", returnNote: "", decidedAt: null } } }
        );
      }
      throw error;
    }
  } else if (["resolved_no_action", "closed"].includes(status)) {
    const hasOtherOpenDispute = await Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund"] } });
    const activeRefundForSeller = (order.refunds || []).some((item) =>
      ["pending", "processing", "needs_attention", "pending_review"].includes(item.status) &&
      (item.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id))
    );
    const failedRefundForSeller = ["processing", "needs_attention", "failed"].includes(sub.refundStatus);
    if (!hasOtherOpenDispute && order.payment?.status === "paid" && sub.status === "delivered") {
      await SubOrder.updateOne(
        { _id: sub._id, status: "delivered", payoutStatus: "held" },
        { $set: {
          disputeLock: false,
          payoutStatus: activeRefundForSeller || failedRefundForSeller ? "held" : sub.receivedAt ? "eligible" : "not_ready",
        } }
      );
    }
  }

  await logAudit(req, { action: "dispute_resolved", targetType: "dispute", targetId: dispute._id, targetLabel: `Order ${dispute.orderNumber}`, reason: dispute.adminNote, meta: { outcome: status, refundAmount: status === "resolved_refund" ? refundAmount : 0 } });
  if (status === "resolved_refund") {
    await refreshParentDisputeStatus(dispute.order);
  return res.json({ dispute: { _id: dispute._id, status: dispute.status, adminNote: dispute.adminNote, resolvedAt: dispute.resolvedAt }, refund });
  }
  try {
    const outcomeText = status === "resolved_refund"
      ? `was resolved with a buyer refund of GHS ${refundAmount.toFixed(2)}`
      : status === "resolved_no_action" ? "was resolved in the seller's favour; the seller balance can now be paid when eligible" : "was closed without a financial change";
    await Notification.insertMany([
      { recipient: dispute.buyer, type: "general", title: "Your reported problem was reviewed", message: `Your report on order ${dispute.orderNumber} ${outcomeText}. Note from our team: ${dispute.adminNote}`, link: `/dashboard/orders?order=${dispute.order}`, isRead: false, relatedOrder: dispute.order },
      { recipient: dispute.seller, type: "general", title: "A dispute on your order was reviewed", message: `The dispute on order ${dispute.orderNumber} ${outcomeText}. Note from our team: ${dispute.adminNote}`, link: `/dashboard/sales?sub=${dispute.subOrder}`, isRead: false, relatedOrder: dispute.order },
    ]);
  } catch (err) { console.error("dispute notification failed:", err.message); }
  res.json({ dispute: { _id: dispute._id, status: dispute.status, adminNote: dispute.adminNote, resolvedAt: dispute.resolvedAt }, refund });
});


/**
 * Finalize a staged split only after its buyer refund is confirmed processed.
 * The seller's payout is then released through the shared PAYOUT_MODE engine.
 */
exports.finalizeSplitDispute = async (disputeId) => {
  const dispute = await Dispute.findOne({ _id: disputeId, status: "resolving_split" }).lean();
  if (!dispute) return { skipped: true, reason: "Split dispute is not awaiting finalization." };
  const resolution = dispute.resolution || {};
  const order = await ShopOrder.findById(dispute.order).lean();
  const sub = await SubOrder.findById(dispute.subOrder).lean();
  if (!order || !sub) return { skipped: true, reason: "Split dispute order could not be found." };

  if (Number(resolution.buyerShareAmount || 0) > 0) {
    const refund = (order.refunds || []).find((item) => item.reference === resolution.refundReference);
    if (!refund || refund.status !== "processed") {
      return { pending: true, reason: "The buyer refund must be confirmed by Paystack before seller payout is released." };
    }
  }

  const now = new Date();
  const sellerNet = Math.max(0, Number(resolution.sellerNetPayout || 0));
  const updatedSub = await SubOrder.findOneAndUpdate(
    { _id: sub._id, disputeLock: true, payoutStatus: "held" },
    { $set: {
      disputeLock: false,
      ...(sellerNet > 0 ? { payoutStatus: "eligible", receivedAt: sub.receivedAt || now, receivedBy: sub.receivedBy || "system" } : { payoutStatus: "not_ready" }),
    } },
    { returnDocument: "after" }
  ).lean();
  if (!updatedSub && sub.disputeLock) return { skipped: true, reason: "Seller payout hold changed; reconciliation is required." };

  const completed = await Dispute.findOneAndUpdate(
    { _id: dispute._id, status: "resolving_split" },
    { $set: { status: "resolved_split", resolvedAt: now } },
    { returnDocument: "after" }
  ).lean();
  if (!completed) return { skipped: true, reason: "Split dispute state changed during finalization." };
  await refreshParentDisputeStatus(order._id);

  if (updatedSub?.launchPromoApplied && sellerNet > 0) {
    try {
      const { completeSellerLaunchOrder } = require("../services/sellerLaunchPromotion");
      await completeSellerLaunchOrder(updatedSub.seller, order._id, updatedSub.launchPromoDiscount);
    } catch (error) {
      console.error("founding seller promotion split-dispute completion failed:", error.message);
    }
  }

  let payout = null;
  if (sellerNet > 0) {
    try {
      const { executeSellerPayout } = require("../services/sellerPayoutTransferService");
      payout = await executeSellerPayout({ orderId: order._id, subOrderId: sub._id });
    } catch (error) {
      payout = { skipped: true, reason: "Seller share is eligible but payout needs admin review: " + error.message };
    }
  }

  try {
    await Notification.insertMany([
      { recipient: completed.buyer, type: "general", title: "Dispute split resolved", message: "The dispute on order " + completed.orderNumber + " has been resolved. Your refund share is GHS " + Number(resolution.buyerShareAmount || 0).toFixed(2) + ".", link: "/dashboard/orders?order=" + completed.order, isRead: false, relatedOrder: completed.order },
      { recipient: completed.seller, type: "general", title: "Dispute split resolved", message: "The dispute on order " + completed.orderNumber + " has been resolved. Your gross share is GHS " + Number(resolution.sellerShareAmount || 0).toFixed(2) + "; your net payout is GHS " + sellerNet.toFixed(2) + ".", link: "/dashboard/sales?sub=" + completed.subOrder, isRead: false, relatedOrder: completed.order },
    ]);
  } catch (error) { console.error("split dispute notification failed:", error.message); }

  return { ok: true, dispute: completed, payout };
};

/** POST /api/admin/disputes/:id/split */
exports.resolveDisputeSplit = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new HttpError(400, "Invalid dispute id");
  const note = typeof req.body?.adminNote === "string" ? req.body.adminNote.trim() : "";
  if (note.length < 3 || note.length > 500) throw new HttpError(400, "Add a note of 3 to 500 characters.");
  const returnRequired = req.body?.returnRequired === true;
  const returnDirection = returnRequired ? req.body?.returnDirection : "none";
  if (returnRequired && !["buyer_to_seller", "seller_to_buyer"].includes(returnDirection)) throw new HttpError(400, "Choose who must return the product.");

  const current = await Dispute.findOne({ _id: id, status: "open" }).lean();
  if (!current) throw new HttpError(409, "Only an open dispute can be split. Refresh and review its current status.");
  const [sub, order] = await Promise.all([
    SubOrder.findById(current.subOrder).select("subtotal refundedSubtotal sellerAmount refundedSellerAmount platformFee refundedPlatformFee payoutStatus status receivedAt refundStatus refundReference").lean(),
    ShopOrder.findById(current.order).lean(),
  ]);
  if (!sub || !order || order.payment?.status !== "paid" || sub.status !== "delivered") {
    throw new HttpError(409, "A split requires a paid and delivered seller order.");
  }
  if (sub.payoutStatus === "paid" || sub.payoutStatus === "test_completed" || sub.payoutTransferReference) {
    throw new HttpError(409, "This seller has already been paid. A split cannot be executed safely.");
  }
  if (sub.refundStatus === "processing" || sub.refundStatus === "needs_attention" ||
      (order.refunds || []).some((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) &&
        (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id)))) {
    throw new HttpError(409, "A refund is already in progress for this seller order. Reconcile it before splitting.");
  }

  const remainingAmount = Math.max(0, Math.round((Number(sub.subtotal || 0) - Number(sub.refundedSubtotal || 0)) * 100) / 100);
  let split;
  try {
    split = calculateDisputeRefund({
      remainingAmount,
      splitMode: req.body?.splitMode || "amount",
      buyerSharePercent: req.body?.buyerSharePercent,
      refundAmount: req.body?.buyerShareAmount,
      commissionBps: Number(order.payment?.commissionBps ?? 0),
      platformFeeRemaining: Math.max(0, Number(sub.platformFee || 0) - Number(sub.refundedPlatformFee || 0)),
    });
  } catch (error) { throw new HttpError(400, error.message); }

  const now = new Date();
  const staged = await Dispute.findOneAndUpdate(
    { _id: id, status: "open" },
    { $set: {
      status: "resolving_split",
      adminNote: note,
      resolution: {
        outcome: "split",
        refundAmount: split.refundAmount,
        buyerShareAmount: split.buyerShareAmount,
        sellerShareAmount: split.sellerShareAmount,
        sellerGrossRemainder: split.sellerGrossRemainder,
        platformCommission: split.platformCommission,
        sellerNetPayout: split.sellerNetPayout,
        splitMode: split.splitMode,
        buyerSharePercent: split.buyerSharePercent,
        returnRequired: req.body?.returnRequired === true,
        returnDirection: req.body?.returnRequired === true ? req.body?.returnDirection : "none",
        returnNote: String(req.body?.returnNote || "").trim().slice(0, 500),
        decidedAt: now,
      },
    } },
    { returnDocument: "after" }
  ).lean();
  if (!staged) throw new HttpError(409, "The dispute changed while the split was being prepared.");
  const locked = await SubOrder.findOneAndUpdate(
    { _id: sub._id, payoutStatus: { $nin: ["queued", "paid", "test_completed"] }, disputeLock: { $ne: true } },
    { $set: { disputeLock: true, payoutStatus: "held" } },
    { returnDocument: "after" }
  ).lean();
  if (!locked) {
    await Dispute.updateOne({ _id: id, status: "resolving_split" }, { $set: { status: "open" }, $unset: { resolution: 1 } });
    throw new HttpError(409, "Seller payout could not be locked. Refresh and retry.");
  }

  let refund = null;
  if (split.buyerShareAmount > 0) {
    refund = await refundSellerAllocation(sub._id, {
      amount: split.buyerShareAmount,
      allowDisputeResolution: true,
      actorId: req.user.id,
      actorRole: "admin",
      reason: note,
    });
    if (refund.skipped) {
      await Dispute.updateOne({ _id: id, status: "resolving_split" }, { $set: { status: "open" }, $unset: { resolution: 1 } });
      await SubOrder.updateOne({ _id: sub._id, disputeLock: true }, { $set: { disputeLock: false, payoutStatus: "held" } });
      throw new HttpError(409, refund.reason || "Paystack refund could not be prepared. The seller balance remains held.");
    }
    await Dispute.updateOne(
      { _id: id, status: "resolving_split" },
      { $set: { "resolution.refundReference": refund.reference || "" } }
    );
    const latestOrder = await ShopOrder.findById(order._id).lean();
    const latestRefund = (latestOrder?.refunds || []).find((item) => item.reference === refund.reference);
    if (latestRefund?.status !== "processed") {
      await logAudit(req, { action: "dispute_split_staged", targetType: "dispute", targetId: id, targetLabel: "Order " + current.orderNumber, reason: note,
        meta: { buyerShareAmount: split.buyerShareAmount, sellerShareAmount: split.sellerShareAmount, platformCommission: split.platformCommission, sellerNetPayout: split.sellerNetPayout, refundReference: refund.reference || "", refundStatus: latestRefund?.status || refund.status || "processing" } });
      const message = latestRefund?.status === "failed" || refund.status === "failed"
        ? "Paystack could not complete the buyer refund. In STARTER_PIN mode, use the manual refund action in Payments after sending the buyer's money externally. Seller payout remains held."
        : "Buyer refund submitted. Seller payout remains held until Paystack confirms the refund.";
      return res.status(202).json({ ok: true, status: "resolving_split", split, refund: { ...refund, status: latestRefund?.status || refund.status }, message });
    }
  }

  const result = await exports.finalizeSplitDispute(id);
  await logAudit(req, { action: "dispute_split_resolved", targetType: "dispute", targetId: id, targetLabel: "Order " + current.orderNumber, reason: note,
    meta: { buyerShareAmount: split.buyerShareAmount, sellerShareAmount: split.sellerShareAmount, platformCommission: split.platformCommission, sellerNetPayout: split.sellerNetPayout, refundReference: refund?.reference || "" } });
  return res.status(200).json({ ok: true, status: "resolved_split", split, refund, payout: result.payout || null });
});
