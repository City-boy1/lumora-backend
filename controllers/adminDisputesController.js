const mongoose = require("mongoose");
const Dispute = require("../models/dispute");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const User = require("../models/user");
const Notification = require("../models/notification");
const { logAudit } = require("../utils/audit");
const { HttpError, asyncHandler } = require("../utils/validate");
const { refundSellerAllocation } = require("../services/sellerOrderRefundService");

const STATUSES = ["open", "resolved_refund", "resolved_no_action", "closed"];
const RESOLUTIONS = ["resolved_refund", "resolved_no_action", "closed"];
const PAGE_SIZE = 20;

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
    SubOrder.find({ _id: { $in: subIds } }).select("subtotal refundedSubtotal sellerAmount refundedSellerAmount payoutStatus status receivedAt").lean(),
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

  const current = await Dispute.findOne({ _id: id, status: "open" }).lean();
  if (!current) {
    const exists = await Dispute.exists({ _id: id });
    if (!exists) throw new HttpError(404, "Dispute not found");
    throw new HttpError(409, "This dispute has already been resolved");
  }
  const sub = await SubOrder.findById(current.subOrder).lean();
  const order = await ShopOrder.findById(current.order).lean();
  if (!sub || !order) throw new HttpError(404, "The seller order or payment record could not be found");

  let refundAmount = 0;
  let remainingRefundable = 0;
  if (status === "resolved_refund") {
    if (order.payment?.status !== "paid" || sub.status !== "delivered") throw new HttpError(409, "A dispute refund requires a paid and delivered seller order.");
    refundAmount = Number(req.body?.refundAmount);
    const reserved = (order.refunds || []).filter((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status))
      .reduce((sum, refund) => sum + (refund.sellerAllocations || []).filter((allocation) => String(allocation.subOrder) === String(sub._id)).reduce((inner, allocation) => inner + Number(allocation.amount || 0), 0), 0);
    const remaining = Math.max(0, Number(sub.subtotal || 0) - Number(sub.refundedSubtotal || 0) - reserved);
    remainingRefundable = remaining;
    if (!Number.isFinite(refundAmount) || refundAmount <= 0 || !Number.isInteger(refundAmount * 100) || refundAmount > remaining) throw new HttpError(400, "Enter a refund amount with up to two decimal places within this seller order remaining balance.");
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
    const hasOtherOpenDispute = await Dispute.exists({ subOrder: sub._id, status: "open" });
    if (!hasOtherOpenDispute && order.payment?.status === "paid" && sub.status === "delivered") {
      await SubOrder.updateOne({ _id: sub._id, status: "delivered", payoutStatus: "held" }, { $set: { payoutStatus: sub.receivedAt ? "eligible" : "not_ready" } });
    }
  }

  await logAudit(req, { action: "dispute_resolved", targetType: "dispute", targetId: dispute._id, targetLabel: `Order ${dispute.orderNumber}`, reason: dispute.adminNote, meta: { outcome: status, refundAmount: status === "resolved_refund" ? refundAmount : 0 } });
  if (status === "resolved_refund") {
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
