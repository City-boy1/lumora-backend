const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const { asyncHandler, oneOf, parsePage, optionalQueryText, escapeRegex } = require("../utils/validate");

const PAGE_SIZE = 25;
const PAYMENT_STATUSES = ["pending", "paid", "failed", "cancelled", "refunded"];
const REFUND_STATUSES = ["none", "pending_review", "processing", "refunded", "failed"];

// Read-only financial oversight. This endpoint never initiates refunds or transfers.
exports.listPaymentOversight = asyncHandler(async (req, res) => {
  const status = oneOf(req.query.status, PAYMENT_STATUSES, "payment status");
  const refundStatus = oneOf(req.query.refundStatus, REFUND_STATUSES, "refund status");
  const search = optionalQueryText(req.query.search, { max: 80, label: "search" });
  const page = parsePage(req.query.page);
  const filter = {};
  if (status) filter["payment.status"] = status;
  if (refundStatus) filter["payment.refundStatus"] = refundStatus;
  if (search) {
    const safe = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ orderNumber: safe }, { "payment.reference": safe }];
  }

  const [orders, total, paid, pending, failed, refundReview, payout] = await Promise.all([
    ShopOrder.find(filter)
      .select("orderNumber buyer grandTotal itemsTotal deliveryFee payment createdAt updatedAt")
      .populate("buyer", "name email")
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .lean(),
    ShopOrder.countDocuments(filter),
    ShopOrder.aggregate([
      { $match: { "payment.status": "paid" } },
      { $group: { _id: null, amount: { $sum: "$grandTotal" }, count: { $sum: 1 } } },
    ]),
    ShopOrder.aggregate([
      { $match: { "payment.status": "pending" } },
      { $group: { _id: null, amount: { $sum: "$grandTotal" }, count: { $sum: 1 } } },
    ]),
    ShopOrder.countDocuments({ "payment.status": "failed" }),
    ShopOrder.aggregate([
      { $match: { "payment.refundStatus": "pending_review" } },
      { $group: { _id: null, amount: { $sum: "$grandTotal" }, count: { $sum: 1 } } },
    ]),
    SubOrder.aggregate([
      { $match: { payoutStatus: { $in: ["eligible", "held", "queued", "paid"] } } },
      { $group: {
        _id: "$payoutStatus",
        amount: { $sum: "$sellerAmount" },
        count: { $sum: 1 },
      } },
    ]),
  ]);

  const subOrders = orders.length
    ? await SubOrder.find({ order: { $in: orders.map((order) => order._id) } })
        .select("order seller store subtotal sellerAmount platformFee payoutStatus status receivedAt")
        .populate("seller", "name email")
        .lean()
    : [];
  const subsByOrder = new Map();
  for (const sub of subOrders) {
    const key = String(sub.order);
    if (!subsByOrder.has(key)) subsByOrder.set(key, []);
    subsByOrder.get(key).push({
      store: sub.store?.name || "Store",
      seller: sub.seller?.name || "Seller",
      sellerEmail: sub.seller?.email || "",
      subtotal: sub.subtotal || 0,
      platformFee: sub.platformFee || 0,
      sellerAmount: sub.sellerAmount || 0,
      payoutStatus: sub.payoutStatus || "not_ready",
      orderStatus: sub.status || "placed",
      receivedAt: sub.receivedAt || null,
    });
  }

  const payoutSummary = Object.fromEntries(
    payout.map((row) => [row._id, { count: row.count, amount: row.amount }])
  );

  res.json({
    transactions: orders.map((order) => ({
      _id: order._id,
      orderNumber: order.orderNumber,
      buyer: order.buyer ? { name: order.buyer.name || "Buyer", email: order.buyer.email || "" } : null,
      grandTotal: order.grandTotal,
      itemsTotal: order.itemsTotal,
      deliveryFee: order.deliveryFee,
      sellerBreakdown: subsByOrder.get(String(order._id)) || [],
      payment: {
        provider: order.payment?.provider || "",
        method: order.payment?.method || "",
        status: order.payment?.status || "unknown",
        reference: order.payment?.reference || "",
        paidAt: order.payment?.paidAt || null,
        channel: order.payment?.channel || "",
        refundStatus: order.payment?.refundStatus || "none",
        gatewayTransactionId: order.payment?.gatewayTransactionId || "",
        initializationStatus: order.payment?.initializationStatus || "not_started",
      },
      createdAt: order.createdAt,
    })),
    summary: {
      paid: { count: paid[0]?.count || 0, amount: paid[0]?.amount || 0 },
      pending: { count: pending[0]?.count || 0, amount: pending[0]?.amount || 0 },
      failedCount: failed,
      refundReview: { count: refundReview[0]?.count || 0, amount: refundReview[0]?.amount || 0 },
      payouts: {
        eligible: payoutSummary.eligible || { count: 0, amount: 0 },
        held: payoutSummary.held || { count: 0, amount: 0 },
        queued: payoutSummary.queued || { count: 0, amount: 0 },
        paid: payoutSummary.paid || { count: 0, amount: 0 },
      },
    },
    total,
    page,
    pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
  });
});


// GET /api/admin/payouts — seller-by-seller settlement workspace.
// Payouts are recorded manually after an external transfer; this endpoint never moves money.
const Dispute = require("../models/dispute");
const { HttpError, requireObjectId, requireText } = require("../utils/validate");
const { logAudit } = require("../utils/audit");

exports.listSellerPayouts = asyncHandler(async (req, res) => {
  const payoutStatus = oneOf(req.query.status, ["held", "eligible", "queued", "paid"], "payout status");
  const page = parsePage(req.query.page);
  const filter = { payoutStatus: { $in: payoutStatus ? [payoutStatus] : ["held", "eligible", "queued", "paid"] } };
  const [rows, total] = await Promise.all([
    SubOrder.find(filter).populate("seller", "name email").sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
    SubOrder.countDocuments(filter),
  ]);
  const orderIds = [...new Set(rows.map((row) => String(row.order)))];
  const orders = await ShopOrder.find({ _id: { $in: orderIds } })
    .select("orderNumber payment.status payment.refundStatus payment.reference createdAt")
    .lean();
  const orderById = new Map(orders.map((order) => [String(order._id), order]));
  const disputeRows = rows.length ? await Dispute.find({ subOrder: { $in: rows.map((row) => row._id) }, status: "open" }).select("subOrder").lean() : [];
  const disputed = new Set(disputeRows.map((row) => String(row.subOrder)));
  res.json({
    payouts: rows.map((row) => {
      const order = orderById.get(String(row.order));
      return {
        _id: row._id,
        orderNumber: order?.orderNumber || "",
        seller: { _id: row.seller?._id, name: row.seller?.name || "Seller", email: row.seller?.email || "" },
        store: row.store?.name || "Store",
        subtotal: row.subtotal || 0,
        platformFee: row.platformFee || 0,
        sellerAmount: row.sellerAmount || 0,
        payoutStatus: row.payoutStatus,
        orderStatus: row.status,
        receivedAt: row.receivedAt || null,
        paymentStatus: order?.payment?.status || "unknown",
        refundStatus: order?.payment?.refundStatus || "none",
        hasOpenDispute: disputed.has(String(row._id)),
        transferReference: row.payoutTransferReference || "",
        paidAt: row.payoutPaidAt || null,
        note: row.payoutNote || "",
        createdAt: row.createdAt,
      };
    }),
    total, page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
  });
});

// PATCH /api/admin/sub-orders/:id/payout/queue
exports.queueSellerPayout = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "sub-order id");
  const sub = await SubOrder.findById(id).lean();
  if (!sub) throw new HttpError(404, "Seller order not found");
  const order = await ShopOrder.findById(sub.order).select("orderNumber payment.status payment.refundStatus").lean();
  if (!order) throw new HttpError(404, "Parent order not found");
  if (sub.payoutStatus !== "eligible" || sub.status !== "delivered" || !sub.receivedAt ||
      order.payment?.status !== "paid" || !["none", "failed"].includes(order.payment?.refundStatus) ||
      await Dispute.exists({ subOrder: id, status: "open" })) {
    throw new HttpError(409, "This seller payout is not eligible to be queued. Check delivery, payment, refund and dispute status.");
  }
  const updated = await SubOrder.findOneAndUpdate(
    { _id: id, payoutStatus: "eligible", status: "delivered", receivedAt: { $ne: null } },
    { $set: { payoutStatus: "queued" } },
    { returnDocument: "after" }
  ).lean();
  if (!updated) throw new HttpError(409, "Payout status changed. Refresh and try again.");
  await logAudit(req, {
    action: "seller_payout_queued", targetType: "subOrder", targetId: id,
    targetLabel: `Order ${order.orderNumber}`,
    meta: { seller: String(sub.seller), subtotal: sub.subtotal, platformFee: sub.platformFee, sellerAmount: sub.sellerAmount },
  });
  res.json({ ok: true, payoutStatus: updated.payoutStatus });
});

// PATCH /api/admin/sub-orders/:id/payout/paid
// Admin confirms an already-completed external transfer and records its reference.
exports.recordSellerPayoutPaid = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "sub-order id");
  const transferReference = requireText(req.body?.transferReference, { min: 4, max: 120, label: "Transfer reference" });
  const note = req.body?.note === undefined ? "" : requireText(req.body.note, { min: 0, max: 300, label: "Note" });
  const sub = await SubOrder.findById(id).lean();
  if (!sub) throw new HttpError(404, "Seller order not found");
  if (sub.payoutStatus !== "queued") throw new HttpError(409, "Only a queued payout can be marked paid.");
  const order = await ShopOrder.findById(sub.order).select("orderNumber payment.status payment.refundStatus").lean();
  if (!order || order.payment?.status !== "paid" || !["none", "failed"].includes(order.payment?.refundStatus) ||
      sub.status !== "delivered" || !sub.receivedAt ||
      await Dispute.exists({ subOrder: id, status: "open" })) {
    throw new HttpError(409, "This payout is blocked by payment, refund, delivery or dispute status.");
  }
  const now = new Date();
  const updated = await SubOrder.findOneAndUpdate(
    { _id: id, payoutStatus: "queued", payoutTransferReference: { $in: ["", null] } },
    { $set: { payoutStatus: "paid", payoutTransferReference: transferReference, payoutPaidAt: now, payoutNote: note } },
    { returnDocument: "after" }
  ).lean();
  if (!updated) throw new HttpError(409, "Payout changed or already recorded. Refresh and check its status.");
  await logAudit(req, {
    action: "seller_payout_paid", targetType: "subOrder", targetId: id,
    targetLabel: `Order ${order.orderNumber}`,
    reason: note,
    meta: { seller: String(sub.seller), sellerAmount: sub.sellerAmount, transferReference, paidAt: now },
  });
  res.json({ ok: true, payoutStatus: updated.payoutStatus, transferReference, paidAt: now });
});
