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
