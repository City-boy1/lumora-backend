const mongoose = require("mongoose");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const crypto = require("crypto");
const { createRefund, retryRefund, listRefundBanks, resolveBankAccount, fetchRefundByReference, fetchRefundById, fetchRefundsForTransaction, verifySellerTransfer, verifyPayment } = require("../services/paymentService");
const { asyncHandler, oneOf, parsePage, optionalQueryText, escapeRegex } = require("../utils/validate");
const { buildRefundAllocation } = require("../services/refundAllocation");
const { PAYOUT_MODES, getPayoutMode } = require("../services/payoutMode");
const { resolveSellerPayoutStatus } = require("../services/payoutStatus");

const PAGE_SIZE = 25;

async function refreshRefundBlockedPayouts(orderId) {
  const order = await ShopOrder.findById(orderId).select("payment.status refunds").lean();
  if (!order) return;
  const subs = await SubOrder.find({ order: orderId, payoutStatus: { $nin: ["queued", "paid"] }, disputeLock: { $ne: true } })
    .select("_id status receivedAt subtotal refundedSubtotal sellerAmount refundedSellerAmount sellerFeeDeduction refundStatus disputeLock payoutTransferStatus payoutTransferReference").lean();
  if (!subs.length) return;
  const openDisputes = await Dispute.find({ subOrder: { $in: subs.map((sub) => sub._id) }, status: { $in: ["open", "resolving_refund", "resolving_split"] } })
    .select("subOrder").lean();
  const disputed = new Set(openDisputes.map((row) => String(row.subOrder)));
  // A refund on another seller sub-order must not block this seller's payout.
  const canRelease = order.payment?.status === "paid";
  for (const sub of subs) {
    const activeRefund = (order.refunds || []).some((refund) =>
      ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) &&
      (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id))
    );
    const nextPayoutStatus = resolveSellerPayoutStatus({
      orderStatus: sub.status,
      subtotal: sub.subtotal,
      refundedSubtotal: sub.refundedSubtotal,
      sellerAmount: sub.sellerAmount,
      refundedSellerAmount: sub.refundedSellerAmount,
      sellerFeeDeduction: sub.sellerFeeDeduction,
      activeRefund,
      refundStatus: sub.refundStatus,
      disputeOpen: disputed.has(String(sub._id)),
      paymentPaid: canRelease,
      receivedAt: sub.receivedAt,
    });
    await SubOrder.updateOne(
      { _id: sub._id, payoutStatus: { $nin: ["queued", "paid"] }, disputeLock: { $ne: true } },
      { $set: { payoutStatus: nextPayoutStatus } }
    );
  }
}

const PAYMENT_STATUSES = ["pending", "paid", "failed", "cancelled", "refunded"];
const REFUND_STATUSES = ["none", "pending_review", "processing", "needs_attention", "partially_refunded", "refunded", "failed"];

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
      .select("orderNumber buyer grandTotal itemsTotal deliveryFee payment refunds createdAt updatedAt")
      .populate("buyer", "name email")
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .lean(),
    ShopOrder.countDocuments(filter),
    ShopOrder.aggregate([
      { $match: { "payment.status": "paid" } },
      { $group: { _id: null, amount: { $sum: { $ifNull: ["$payment.amount", "$grandTotal"] } }, count: { $sum: 1 } } },
    ]),
    ShopOrder.aggregate([
      { $match: { "payment.status": "pending" } },
      { $group: { _id: null, amount: { $sum: "$grandTotal" }, count: { $sum: 1 } } },
    ]),
    ShopOrder.countDocuments({ "payment.status": "failed" }),
    SubOrder.aggregate([
      { $match: { status: "cancelled" } },
      { $lookup: { from: "shoporders", localField: "order", foreignField: "_id", as: "parent" } },
      { $unwind: "$parent" },
      { $match: { "parent.payment.status": "paid" } },
      { $addFields: {
        _sellerRefundable: { $max: [0, { $subtract: ["$subtotal", { $ifNull: ["$refundedSubtotal", 0] }] }] },
        _activeRefunds: { $filter: {
          input: { $ifNull: ["$parent.refunds", []] }, as: "refund",
          cond: { $in: ["$$refund.status", ["pending", "processing", "needs_attention", "pending_review"]] },
        } },
      } },
      { $addFields: {
        _reservedForThisSub: { $sum: { $map: {
          input: "$_activeRefunds", as: "refund",
          in: { $sum: { $map: {
            input: { $filter: { input: { $ifNull: ["$$refund.sellerAllocations", []] }, as: "allocation", cond: { $eq: ["$$allocation.subOrder", "$_id"] } } },
            as: "allocation", in: "$$allocation.amount",
          } } },
        } } },
      } },
      { $addFields: {
        _remaining: { $max: [0, { $subtract: ["$_sellerRefundable", "$_reservedForThisSub"] }] },
      } },
      { $match: { $or: [{ _remaining: { $gt: 0 } }, { _reservedForThisSub: { $gt: 0 } }] } },
      { $group: { _id: null, amount: { $sum: { $add: ["$_remaining", "$_reservedForThisSub"] } }, count: { $sum: 1 } } },
    ]),
    SubOrder.aggregate([
      { $match: { payoutStatus: { $in: ["eligible", "held", "queued", "paid", "cancelled"] } } },
      { $group: {
        _id: "$payoutStatus",
        amount: { $sum: { $max: [0, { $subtract: [{ $subtract: ["$sellerAmount", { $ifNull: ["$refundedSellerAmount", 0] }] }, { $ifNull: ["$sellerFeeDeduction", 0] }] }] } },
        count: { $sum: 1 },
      } },
    ]),
  ]);

  const subOrders = orders.length
    ? await SubOrder.find({ order: { $in: orders.map((order) => order._id) } })
        .select("order seller store subtotal sellerAmount platformFee refundedSubtotal refundedSellerAmount refundedPlatformFee sellerFeeDeduction refundStatus refundReference refundAmount payoutStatus status receivedAt cancelledBy cancelledByRole timeline")
        .populate("seller", "name email")
        .populate("cancelledBy", "name email")
        .lean()
    : [];
  const subsByOrder = new Map();
  for (const sub of subOrders) {
    const key = String(sub.order);
    if (!subsByOrder.has(key)) subsByOrder.set(key, []);
    const parentOrder = orders.find((item) => String(item._id) === key);
    const activeRefunds = (parentOrder?.refunds || []).filter((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status));
    const reservedForSub = activeRefunds.reduce((sum, refund) => sum + (refund.sellerAllocations || [])
      .filter((allocation) => String(allocation.subOrder) === String(sub._id))
      .reduce((inner, allocation) => inner + Number(allocation.amount || 0), 0), 0);
    subsByOrder.get(key).push({
      subOrderId: String(sub._id),
      store: sub.store?.name || "Store",
      seller: sub.seller?.name || "Seller",
      sellerEmail: sub.seller?.email || "",
      subtotal: sub.subtotal || 0,
      platformFee: sub.platformFee || 0,
      sellerAmount: sub.sellerAmount || 0,
      refundedSubtotal: Number(sub.refundedSubtotal || 0),
      refundableAmount: Math.max(0, Math.round((Number(sub.subtotal || 0) - Number(sub.refundedSubtotal || 0) - reservedForSub) * 100) / 100),
      reservedRefundAmount: Math.round(reservedForSub * 100) / 100,
      refundedSellerAmount: Number(sub.refundedSellerAmount || 0),
      refundedPlatformFee: Number(sub.refundedPlatformFee || 0),
      sellerFeeDeduction: Number(sub.sellerFeeDeduction || 0),
      sellerNetAfterRefunds: Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0) - Number(sub.sellerFeeDeduction || 0)),
      payoutStatus: sub.payoutStatus || "not_ready",
      orderStatus: sub.status || "placed",
      cancelledByRole: sub.cancelledByRole || null,
      cancelledBy: sub.cancelledBy ? { id: String(sub.cancelledBy._id || sub.cancelledBy), name: sub.cancelledBy.name || "", email: sub.cancelledBy.email || "", role: sub.cancelledByRole || "unknown" } : null,
      cancelledAt: [...(sub.timeline || [])].reverse().find((entry) => entry.status === "cancelled")?.at || null,
      cancellationReason: [...(sub.timeline || [])].reverse().find((entry) => entry.status === "cancelled")?.note || "",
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
      grandTotal: Number(order.payment?.amount ?? order.grandTotal),
      baseAmount: Number(order.payment?.baseAmount ?? order.grandTotal),
      itemsTotal: order.itemsTotal,
      deliveryFee: order.deliveryFee,
      sellerBreakdown: subsByOrder.get(String(order._id)) || [],
      payment: {
        provider: order.payment?.provider || "",
        method: order.payment?.method || "",
        status: order.payment?.status || "unknown",
        amount: Number(order.payment?.amount ?? order.grandTotal),
        baseAmount: Number(order.payment?.baseAmount ?? order.grandTotal),
        processingFee: Number(order.payment?.processingFee || 0),
        gatewayFee: Number(order.payment?.gatewayFee || 0),
        reference: order.payment?.reference || "",
        paidAt: order.payment?.paidAt || null,
        channel: order.payment?.channel || "",
        refundStatus: order.payment?.refundStatus || "none",
        gatewayTransactionId: order.payment?.gatewayTransactionId || "",
        initializationStatus: order.payment?.initializationStatus || "not_started",
        refundedAmount: Number(order.payment?.refundedAmount || 0),
        refundReservedAmount: Number(order.payment?.refundReservedAmount || 0),
        refundableAmount: Math.max(0, Math.round((Number(order.payment?.amount ?? order.grandTotal ?? 0) - Number(order.payment?.refundedAmount || 0) - Number(order.payment?.refundReservedAmount || 0)) * 100) / 100),
        refunds: (order.refunds || []).map((refund) => ({
          reference: refund.reference,
          paystackRefundId: refund.paystackRefundId || "",
          amount: refund.amount,
          status: refund.status,
          reason: refund.reason,
          adminNote: refund.adminNote,
          initiatedAt: refund.initiatedAt,
          processedAt: refund.processedAt,
          deliveryAmount: Number(refund.deliveryAmount || 0),
          processingFeeAmount: Number(refund.processingFeeAmount || 0),
          provider: refund.provider || "paystack",
          manualReference: refund.manualReference || "",
          replacesReference: refund.replacesReference || "",
          sellerAllocations: (refund.sellerAllocations || []).map((allocation) => ({
            subOrder: allocation.subOrder,
            seller: allocation.seller,
            storeName: allocation.storeName,
            amount: Number(allocation.amount || 0),
            sellerAmount: Number(allocation.sellerAmount || 0),
            platformFee: Number(allocation.platformFee || 0),
            processingFeeDeduction: Number(allocation.processingFeeDeduction || 0),
          })),
        })),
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
        cancelled: payoutSummary.cancelled || { count: 0, amount: 0 },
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



/**
 * Reconcile an uncertain buyer payment from Paystack's source of truth.
 * This action never assumes a timeout or browser exit means payment failed.
 */
exports.reconcileBuyerPayment = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "order id");
  const order = await ShopOrder.findById(id).select("orderNumber buyer payment orderStatus").lean();
  if (!order) throw new HttpError(404, "Order not found.");
  if (order.payment?.status === "paid") return res.json({ ok: true, paymentStatus: "paid", message: "Payment is already confirmed." });
  if (!["pending", "cancelled"].includes(order.payment?.status) || !order.payment?.reference) {
    throw new HttpError(409, "Only a pending or expired Paystack payment can be reconciled.");
  }

  let verified;
  try {
    verified = await verifyPayment(order.payment.reference);
  } catch (error) {
    if (Number(error?.statusCode) !== 404) throw new HttpError(503, "Paystack could not be reached. No order or stock status was changed; try reconciliation again.");
    verified = { status: "not_found" };
  }

  const providerStatus = String(verified?.status || "").toLowerCase();
  if (providerStatus === "success") {
    const { markPaid } = require("./paymentController");
    const paid = await markPaid(order.payment.reference, verified);
    if (!paid) throw new HttpError(409, "Paystack reported success, but the amount, currency or reference did not match. This transaction needs manual investigation; no payout was released.");
    await logAudit(req, { action: "buyer_payment_reconciled", targetType: "order", targetId: id, targetLabel: order.orderNumber, reason: "Payment confirmed directly against Paystack." });
    return res.json({ ok: true, paymentStatus: "paid", message: "Paystack confirmed payment. The order is now held for fulfilment." });
  }

  if (["failed", "abandoned", "not_found"].includes(providerStatus)) {
    const { cancelSubOrder } = require("../services/cancelService");
    const subs = await SubOrder.find({ order: id, status: { $ne: "cancelled" } }).select("_id status").lean();
    for (const sub of subs) {
      await cancelSubOrder({
        filter: { _id: sub._id, order: id, status: sub.status },
        role: "system",
        actorId: null,
        reason: "Paystack confirmed that checkout was not completed; reserved stock was released.",
        sellerFault: false,
      });
    }
    const remaining = await SubOrder.countDocuments({ order: id, status: { $ne: "cancelled" } });
    if (remaining > 0) {
      return res.status(202).json({
        ok: true, paymentStatus: "pending", providerStatus,
        message: "Paystack reports no successful payment, but some seller reservations still need to close. Reconcile again shortly; do not start another payment.",
      });
    }
    await ShopOrder.updateOne(
      { _id: id, "payment.status": { $in: ["pending", "cancelled"] } },
      { $set: { "payment.status": "cancelled", "payment.initializationStatus": "failed", orderStatus: "CANCELLED" } }
    );
    await logAudit(req, { action: "buyer_payment_reconciled_unpaid", targetType: "order", targetId: id, targetLabel: order.orderNumber, reason: `Paystack returned ${providerStatus}; unpaid checkout was closed and reserved stock released.` });
    return res.json({ ok: true, paymentStatus: "cancelled", providerStatus, message: "Paystack confirmed no successful payment. The unpaid checkout is closed and reserved stock has been released." });
  }

  // pending/ongoing/unknown is deliberately not cancelled: releasing stock or
  // retrying with a new reference here could create an oversell or double charge.
  return res.status(202).json({
    ok: true,
    paymentStatus: order.payment?.status || "pending",
    providerStatus: providerStatus || "unknown",
    message: "Paystack has not reached a final result. Keep this order pending and reconcile again later; do not create a replacement charge.",
  });
});


// GET /api/admin/payments/:id — complete transaction detail.
exports.getPaymentDetail = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, "Transaction not found");
  const order = await ShopOrder.findById(req.params.id)
    .select("orderNumber buyer address phone itemsTotal deliveryFee grandTotal payment refunds createdAt updatedAt")
    .populate("buyer", "name email phone")
    .lean();
  if (!order) throw new HttpError(404, "Transaction not found");
  const subs = await SubOrder.find({ order: order._id })
    .select("seller store items subtotal platformFee commissionBeforePromo launchPromoApplied launchPromoDiscount sellerAmount refundedSubtotal refundedSellerAmount refundedPlatformFee status timeline receivedAt deliveredAt payoutStatus payoutTransferReference payoutTransferStatus payoutPaidAt cancelledBy cancelledByRole")
    .populate("seller", "name email")
    .populate("cancelledBy", "name email")
    .lean();
  res.json({
    transaction: {
      _id: order._id, orderNumber: order.orderNumber,
      buyer: order.buyer ? { name: order.buyer.name || "", email: order.buyer.email || "", phone: order.buyer.phone || "" } : null,
      address: order.address || null, phone: order.phone || "",
      itemsTotal: Number(order.itemsTotal || 0), deliveryFee: Number(order.deliveryFee || 0), grandTotal: Number(order.grandTotal || 0),
      payment: {
        provider: order.payment?.provider || "", method: order.payment?.method || "", status: order.payment?.status || "unknown",
        reference: order.payment?.reference || "", gatewayTransactionId: order.payment?.gatewayTransactionId || "",
        channel: order.payment?.channel || "", paidAt: order.payment?.paidAt || null,
        initializationStatus: order.payment?.initializationStatus || "not_started",
        processingFee: Number(order.payment?.processingFee || 0),
        gatewayFee: Number(order.payment?.gatewayFee || 0),
        refundStatus: order.payment?.refundStatus || "none", refundedAmount: Number(order.payment?.refundedAmount || 0),
        refundReservedAmount: Number(order.payment?.refundReservedAmount || 0),
        refundableAmount: Math.max(0, Math.round((Number(order.grandTotal || 0) - Number(order.payment?.refundedAmount || 0) - Number(order.payment?.refundReservedAmount || 0)) * 100) / 100),
        refunds: (order.refunds || []).map((refund) => ({
          reference: refund.reference, paystackRefundId: refund.paystackRefundId || "", amount: Number(refund.amount || 0),
          status: refund.status, reason: refund.reason || "", adminNote: refund.adminNote || "",
          initiatedAt: refund.initiatedAt || null, processedAt: refund.processedAt || null,
          deliveryAmount: Number(refund.deliveryAmount || 0),
          sellerAllocations: (refund.sellerAllocations || []).map((a) => ({
            storeName: a.storeName || "", amount: Number(a.amount || 0),
            sellerAmount: Number(a.sellerAmount || 0), platformFee: Number(a.platformFee || 0),
          })),
        })),
      },
      sellers: subs.map((sub) => ({
        id: sub._id, seller: { name: sub.seller?.name || "Seller", email: sub.seller?.email || "" },
        store: sub.store?.name || "Store", items: (sub.items || []).map((item) => ({
          title: item.title || "Item", quantity: Number(item.quantity || 0), unitPrice: Number(item.unitPrice || 0), lineTotal: Number(item.lineTotal || 0), commissionBeforePromo: Number(item.commissionBeforePromo || item.platformFee || 0), launchPromoDiscount: Number(item.launchPromoDiscount || 0),
        })),
        subtotal: Number(sub.subtotal || 0), platformFee: Number(sub.platformFee || 0), commissionBeforePromo: Number(sub.commissionBeforePromo || sub.platformFee || 0), launchPromoApplied: !!sub.launchPromoApplied, launchPromoDiscount: Number(sub.launchPromoDiscount || 0),
        sellerAmount: Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)),
        refundedSellerAmount: Number(sub.refundedSellerAmount || 0), orderStatus: sub.status,
        cancelledByRole: sub.cancelledByRole || null,
        cancelledBy: sub.cancelledBy ? { id: String(sub.cancelledBy._id || sub.cancelledBy), name: sub.cancelledBy.name || "", email: sub.cancelledBy.email || "", role: sub.cancelledByRole || "unknown" } : null,
        cancelledAt: [...(sub.timeline || [])].reverse().find((entry) => entry.status === "cancelled")?.at || null,
        cancellationReason: [...(sub.timeline || [])].reverse().find((entry) => entry.status === "cancelled")?.note || "",
        timeline: (sub.timeline || []).map((entry) => ({ status: entry.status, at: entry.at, note: entry.note || "" })),
        receivedAt: sub.receivedAt || null, deliveredAt: sub.deliveredAt || null,
        payoutStatus: sub.payoutStatus, payoutTransferReference: sub.payoutTransferReference || "",
        payoutTransferStatus: sub.payoutTransferStatus, payoutPaidAt: sub.payoutPaidAt || null,
      })),
      createdAt: order.createdAt, updatedAt: order.updatedAt,
    },
  });
});


// GET /api/admin/payouts — seller-by-seller settlement workspace.
// Payouts are recorded manually after an external transfer; this endpoint never moves money.
const Dispute = require("../models/dispute");
const User = require("../models/user");
const Notification = require("../models/notification");
const { HttpError, requireObjectId, requireText } = require("../utils/validate");
const { logAudit } = require("../utils/audit");



exports.getPayoutReadiness = asyncHandler(async (_req, res) => {
  const key = process.env.PAYSTACK_SECRET_KEY || "";
  const keyMode = key.startsWith("sk_test_") ? "test" : key.startsWith("sk_live_") ? "live" : "missing";
  const payoutMode = getPayoutMode();
  const payoutEncryptionKey = String(process.env.SELLER_PAYOUT_ENCRYPTION_KEY || "").trim();
  const sellerPayoutEncryptionConfigured = /^[a-f0-9]{64}$/i.test(payoutEncryptionKey) || /^[A-Za-z0-9+/_-]{43}=?$/.test(payoutEncryptionKey);
  const [destinations, eligible, processing, needsReview] = await Promise.all([
    SellerPayoutDestination.countDocuments({ status: "confirmed", sellerConfirmedAt: { $ne: null } }),
    SubOrder.countDocuments({ payoutStatus: "eligible", payoutTransferStatus: "not_started", status: "delivered", receivedAt: { $ne: null } }),
    SubOrder.countDocuments({ payoutTransferStatus: { $in: ["initiating", "processing"] } }),
    SubOrder.countDocuments({ payoutTransferStatus: "needs_review" }),
  ]);
  const canAttemptTransfers = payoutMode === PAYOUT_MODES.REGISTERED_AUTO && /^sk_(test|live)_/.test(key);
  res.json({ provider: "Paystack", payoutMode, keyMode, canAttemptTransfers, manualPayoutsEnabled: payoutMode === PAYOUT_MODES.STARTER_PIN,
    starterCollectionLimitGhs: payoutMode === PAYOUT_MODES.STARTER_PIN ? 30000 : null,
    sellerPayoutEncryptionConfigured, confirmedSellerDestinations: destinations, eligibleSellerOrders: eligible,
    transfersProcessing: processing, transfersNeedingReview: needsReview,
    note: payoutMode === PAYOUT_MODES.STARTER_PIN
      ? "Starter mode uses admin-recorded external MoMo/bank payouts because Paystack Transfers are unavailable to Starter businesses. Ghana Starter accounts have a GHS 30,000 lifetime collection limit; upgrade to Registered Business before reaching it."
      : keyMode === "test" ? "Registered auto mode is using Paystack test credentials. No real money will move."
      : "Registered auto mode is selected. Paystack must have activated this business and enabled balance-funded Transfers." });
});

exports.initiateSellerTransfer = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "sub-order id");
  if (getPayoutMode() !== PAYOUT_MODES.REGISTERED_AUTO) throw new HttpError(409, "STARTER_PIN mode requires an admin-recorded external MoMo/bank payout. Paystack Transfers are not available to Starter businesses.");
  const { initiateEligibleSellerPayout } = require("../services/sellerPayoutTransferService");
  const result = await initiateEligibleSellerPayout(id);
  if (result.skipped) throw new HttpError(409, result.reason || "This payout cannot be initiated.");

  await logAudit(req, {
    action: "seller_payout_initiated",
    targetType: "subOrder",
    targetId: id,
    reason: "Admin initiated a Paystack seller transfer after reviewing the eligible settlement.",
    meta: { reference: result.reference, status: result.status || "needs_review" },
  });

  if (result.needsReview) {
    return res.status(202).json({
      message: "Paystack's response was uncertain. The payout is locked for reconciliation; do not initiate another transfer.",
      payout: result,
    });
  }
  res.status(202).json({ message: "Paystack seller transfer submitted.", payout: result });
});

exports.finalizeSellerTransfer = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "sub-order id");
  const otp = String(req.body?.otp || "").trim();
  if (!/^\d{6}$/.test(otp)) throw new HttpError(400, "Enter the six-digit Paystack transfer approval code.");
  const { finalizeSellerPayout } = require("../services/sellerPayoutTransferService");
  const result = await finalizeSellerPayout(id, otp);
  if (result.skipped) throw new HttpError(409, result.reason || "Transfer approval could not be completed.");
  await logAudit(req, { action: "seller_payout_otp_finalized", targetType: "subOrder", targetId: id, reason: "Admin finalized Paystack transfer approval from the LUMORA dashboard.", meta: { reference: result.reference, status: result.status } });
  res.json({ message: "Paystack transfer approval submitted.", payout: result });
});

exports.retrySellerTransfer = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "sub-order id");
  const { retryFailedSellerPayout } = require("../services/sellerPayoutTransferService");
  const result = await retryFailedSellerPayout(id);
  if (!result.initiated && !result.needsReview) throw new HttpError(409, result.reason || "Transfer retry was not started.");
  await logAudit(req, {
    action: "seller_payout_retry",
    targetType: "subOrder",
    targetId: id,
    reason: "Retry of a transfer after Paystack verification confirmed the previous attempt failed, reusing its original reference.",
    meta: { reference: result.reference, status: result.status || "needs_review" },
  });
  if (result.needsReview) {
    return res.status(202).json({ message: "Retry response was uncertain. Reconcile the existing transfer reference before another attempt.", payout: result });
  }
  res.status(202).json({ message: "Paystack transfer retry submitted using the original reference.", payout: result });
});

exports.reconcileSellerTransfer = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "sub-order id");
  const { reconcileSellerPayout } = require("../services/sellerPayoutTransferService");
  const result = await reconcileSellerPayout(id);
  if (!result.reconciled) throw new HttpError(409, result.reason || "Transfer could not be reconciled.");
  const sub = await SubOrder.findById(id).select("payoutStatus payoutTransferStatus payoutTransferReference payoutPaidAt payoutTransferFailureReason").lean();
  res.json({ message: "Paystack transfer status refreshed.", payout: sub });
});

exports.listSellerPayouts = asyncHandler(async (req, res) => {
  const payoutStatus = oneOf(req.query.status, ["held", "eligible", "queued", "paid", "cancelled", "test_completed"], "payout status");
  const page = parsePage(req.query.page);
  const filter = { payoutStatus: { $in: payoutStatus ? [payoutStatus] : ["held", "eligible", "queued", "paid", "cancelled", "test_completed"] } };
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
  const [disputeRows, destinations] = await Promise.all([
    rows.length ? Dispute.find({ subOrder: { $in: rows.map((row) => row._id) }, status: { $in: ["open", "resolving_refund"] } }).select("subOrder").lean() : [],
    rows.length ? SellerPayoutDestination.find({ seller: { $in: [...new Set(rows.map((row) => String(row.seller?._id || row.seller)))] } })
      .select("seller method providerName accountLast4 status sellerConfirmedAt +accountNameEncrypted").lean() : [],
  ]);
  const destinationBySeller = new Map(destinations.map((destination) => [String(destination.seller), destination]));
  const disputed = new Set(disputeRows.map((row) => String(row.subOrder)));
  res.json({
    payouts: rows.map((row) => {
      const order = orderById.get(String(row.order));
      return {
        _id: row._id,
        payoutDestination: (() => {
          const destination = destinationBySeller.get(String(row.seller?._id || row.seller));
          if (!destination) return null;
          return {
            method: destination.method,
            providerName: destination.providerName,
            accountName: destination.accountNameEncrypted ? require("../services/payoutDestinationCrypto").decrypt(destination.accountNameEncrypted) : "",
            accountLast4: destination.accountLast4,
            maskedAccountNumber: "**** " + destination.accountLast4,
            confirmed: destination.status === "confirmed" && !!destination.sellerConfirmedAt && !!destination.accountLast4,
          };
        })(),
        orderNumber: order?.orderNumber || "",
        seller: { _id: row.seller?._id, name: row.seller?.name || "Seller", email: row.seller?.email || "" },
        store: row.store?.name || "Store",
        subtotal: row.subtotal || 0,
        platformFee: row.platformFee || 0,
        sellerAmount: Math.max(0, Number(row.sellerAmount || 0) - Number(row.refundedSellerAmount || 0) - Number(row.sellerFeeDeduction || 0)),
        sellerFeeDeduction: Number(row.sellerFeeDeduction || 0),
        originalSellerAmount: Number(row.sellerAmount || 0),
        refundedSellerAmount: Number(row.refundedSellerAmount || 0),
        refundedSubtotal: Number(row.refundedSubtotal || 0),
        refundedPlatformFee: Number(row.refundedPlatformFee || 0),
        sellerRefundStatus: row.refundStatus || "none",
        sellerRefundAmount: Number(row.refundAmount || 0),
        sellerRefundReference: row.refundReference || "",
        payoutStatus: row.payoutStatus,
        orderStatus: row.status,
        receivedAt: row.receivedAt || null,
        paymentStatus: order?.payment?.status || "unknown",
        refundStatus: order?.payment?.refundStatus || "none",
        hasOpenDispute: disputed.has(String(row._id)),
        transferReference: row.payoutTransferReference || "",
        transferProviderId: row.payoutTransferProviderId || "",
        transferStatus: row.payoutTransferStatus || "not_started",
        transferAttemptedAt: row.payoutTransferAttemptedAt || null,
        transferFailureReason: row.payoutTransferFailureReason || "",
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
  if (getPayoutMode() !== PAYOUT_MODES.STARTER_PIN) throw new HttpError(409, "Manual payout recording is only available in STARTER_PIN mode.");
  const id = requireObjectId(req.params.id, "sub-order id");
  const sub = await SubOrder.findById(id).lean();
  if (!sub) throw new HttpError(404, "Seller order not found");
  const order = await ShopOrder.findById(sub.order).select("orderNumber payment.status payment.refundStatus").lean();
  if (!order) throw new HttpError(404, "Parent order not found");
  if (sub.payoutStatus !== "eligible" || sub.status !== "delivered" || !sub.receivedAt ||
      order.payment?.status !== "paid" || sub.status === "cancelled" ||
      await Dispute.exists({ subOrder: id, status: { $in: ["open", "resolving_refund"] } })) {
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
    meta: { seller: String(sub.seller), subtotal: sub.subtotal, platformFee: sub.platformFee, sellerAmount: Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)), refundedSellerAmount: Number(sub.refundedSellerAmount || 0) },
  });
  res.json({ ok: true, payoutStatus: updated.payoutStatus });
});

// PATCH /api/admin/sub-orders/:id/payout/paid
// Admin confirms an already-completed external transfer and records its reference.
exports.recordSellerPayoutPaid = asyncHandler(async (req, res) => {
  if (getPayoutMode() !== PAYOUT_MODES.STARTER_PIN) throw new HttpError(409, "Manual payout recording is only available in STARTER_PIN mode.");
  const id = requireObjectId(req.params.id, "sub-order id");
  const transferReference = requireText(req.body?.transferReference, { min: 4, max: 120, label: "Transfer reference" });
  const note = req.body?.note === undefined ? "" : requireText(req.body.note, { min: 0, max: 300, label: "Note" });
  const sub = await SubOrder.findById(id).lean();
  if (!sub) throw new HttpError(404, "Seller order not found");
  if (!["eligible", "queued"].includes(sub.payoutStatus)) throw new HttpError(409, "Only an eligible or queued payout can be marked paid.");
  const destination = await SellerPayoutDestination.findOne({ seller: sub.seller }).select("status sellerConfirmedAt").lean();
  if (!destination || destination.status !== "confirmed" || !destination.sellerConfirmedAt) throw new HttpError(409, "Seller payout details have not been confirmed.");
  const order = await ShopOrder.findById(sub.order).select("orderNumber payment.status payment.refundStatus").lean();
  const orderForRefundCheck = await ShopOrder.findById(sub.order).select("refunds").lean();
  const activeRefund = (orderForRefundCheck?.refunds || []).some((refund) =>
    ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) &&
    (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(id))
  );
  if (!order || order.payment?.status !== "paid" || activeRefund ||
      ["processing", "needs_attention", "failed"].includes(sub.refundStatus) ||
      sub.status !== "delivered" || !sub.receivedAt ||
      await Dispute.exists({ subOrder: id, status: { $in: ["open", "resolving_refund"] } })) {
    throw new HttpError(409, "This payout is blocked by payment, refund, delivery or dispute status.");
  }
  const duplicateReference = await SubOrder.findOne({ payoutTransferReference: transferReference, _id: { $ne: id } }).select("_id").lean();
  if (duplicateReference) throw new HttpError(409, "This MoMo or bank transaction reference is already recorded against another seller payout.");
  const now = new Date();
  const updated = await SubOrder.findOneAndUpdate(
    { _id: id, payoutStatus: { $in: ["eligible", "queued"] }, payoutTransferReference: { $in: ["", null] } },
    { $set: { payoutStatus: "paid", payoutTransferReference: transferReference, payoutTransferStatus: "success", payoutTransferDomain: "manual", payoutTransferUpdatedAt: now, payoutPaidAt: now, payoutNote: note } },
    { returnDocument: "after" }
  ).lean();
  if (!updated) throw new HttpError(409, "Payout changed or already recorded. Refresh and check its status.");
  await logAudit(req, {
    action: "seller_payout_paid", targetType: "subOrder", targetId: id,
    targetLabel: `Order ${order.orderNumber}`,
    reason: note,
    meta: { seller: String(sub.seller), sellerAmount: Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)), refundedSellerAmount: Number(sub.refundedSellerAmount || 0), transferReference, paidAt: now },
  });
  await require("../utils/financeNotify").notifyFinance({ subOrderId: id, stage: "payout_manual_success" });
  res.json({ ok: true, payoutStatus: updated.payoutStatus, transferReference, paidAt: now });
});


// PATCH /api/admin/sub-orders/:id/payout/return-to-eligible
// This is only for a queued external payout that has NOT been sent.
// The admin must explicitly confirm that no transfer was made.

/** Verify an already-sent Paystack transfer. This endpoint never sends money. */
exports.verifyAndRecordSellerPayout = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "sub-order id");
  const transferReference = requireText(req.body?.transferReference, { min: 4, max: 120, label: "Paystack transfer reference" });
  const sub = await SubOrder.findById(id).lean();
  if (!sub) throw new HttpError(404, "Seller order not found.");
  if (sub.payoutStatus === "paid" && sub.payoutTransferReference === transferReference) {
    return res.json({ ok: true, payoutStatus: "paid", transferReference, paidAt: sub.payoutPaidAt });
  }
  if (sub.status !== "delivered" || !sub.receivedAt) throw new HttpError(409, "This seller order has not been confirmed as delivered and received.");
  const order = await ShopOrder.findById(sub.order).select("orderNumber payment.status refunds").lean();
  if (!order || order.payment?.status !== "paid") throw new HttpError(409, "The buyer payment is not in a payable state.");
  if (await Dispute.exists({ subOrder: id, status: { $in: ["open", "resolving_refund"] } })) throw new HttpError(409, "This seller order has an open dispute.");
  const activeRefund = (order.refunds || []).some((refund) =>
    ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) &&
    (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(id))
  );
  if (activeRefund) throw new HttpError(409, "A refund for this seller order is still processing. Reconcile the refund first.");
  const destination = await SellerPayoutDestination.findOne({ seller: sub.seller })
    .select("status sellerConfirmedAt +paystackRecipientCode").lean();
  if (!destination || destination.status !== "confirmed" || !destination.sellerConfirmedAt || !destination.paystackRecipientCode) {
    throw new HttpError(409, "The seller payout destination is not confirmed.");
  }
  const expectedAmount = Math.round(Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)) * 100);
  if (expectedAmount < 1) throw new HttpError(409, "There is no remaining seller balance to pay.");
  const duplicate = await SubOrder.findOne({ payoutTransferReference: transferReference, _id: { $ne: id } }).select("_id").lean();
  if (duplicate) throw new HttpError(409, "This Paystack transfer reference is already linked to another seller payout.");
  const transfer = await verifySellerTransfer(transferReference);
  if (String(transfer?.reference || "") !== transferReference) throw new HttpError(409, "Paystack returned a different transfer reference.");
  if (Number(transfer?.amount) !== expectedAmount || String(transfer?.currency || "").toUpperCase() !== "GHS") {
    throw new HttpError(409, "The Paystack transfer amount or currency does not match this seller's remaining payout.");
  }
  const recipientCode = String(transfer?.recipient?.recipient_code || "");
  if (!recipientCode || recipientCode !== String(destination.paystackRecipientCode)) {
    throw new HttpError(409, "The Paystack transfer was not sent to this seller's confirmed payout account.");
  }
  const providerStatus = String(transfer?.status || "").toLowerCase();
  if (!["success", "successful"].includes(providerStatus)) {
    throw new HttpError(409, "Paystack currently reports this transfer as " + (providerStatus || "unknown") + ". LUMORA has not marked it paid.");
  }
  const now = new Date();
  const testMode = String(transfer?.domain || "").toLowerCase() === "test";
  const updated = await SubOrder.findOneAndUpdate(
    { _id: id, payoutStatus: { $nin: ["held", "paid"] }, disputeLock: { $ne: true }, payoutTransferReference: { $in: ["", null, transferReference] } },
    { $set: {
      payoutStatus: testMode ? "test_completed" : "paid",
      payoutTransferReference: transferReference,
      payoutTransferStatus: testMode ? "test_success" : "success",
      payoutTransferProviderId: String(transfer.transfer_code || transfer.id || ""),
      payoutTransferDomain: testMode ? "test" : "live",
      payoutTransferUpdatedAt: now,
      ...(testMode ? { payoutNote: "Paystack test transfer succeeded. No real money was transferred." } : { payoutPaidAt: now, payoutNote: "Verified directly against Paystack transfer status." }),
      payoutTransferFailureReason: "",
    } },
    { new: true }
  ).lean();
  if (!updated) throw new HttpError(409, "This payout changed while it was being reconciled. Refresh and check its status.");
  await logAudit(req, {
    action: testMode ? "seller_payout_test_verified" : "seller_payout_verified",
    targetType: "subOrder", targetId: id, targetLabel: "Order " + order.orderNumber,
    reason: "Paystack transfer reference, amount, currency and recipient verified.",
    meta: { transferReference, amount: expectedAmount / 100, providerStatus, domain: transfer.domain || "" },
  });
  await require("../utils/financeNotify").notifyFinance({ subOrderId: id, stage: testMode ? "payout_test_success" : "payout_success" });
  res.json({ ok: true, payoutStatus: updated.payoutStatus, transferReference, paidAt: updated.payoutPaidAt || null });
});

exports.returnSellerPayoutToEligible = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "sub-order id");
  if (req.body?.confirmNotSent !== true) {
    throw new HttpError(400, "Confirm that no external transfer has been sent before returning this payout.");
  }

  const sub = await SubOrder.findById(id).lean();
  if (!sub) throw new HttpError(404, "Seller order not found.");
  if (sub.payoutStatus !== "queued" || sub.payoutTransferReference) {
    throw new HttpError(409, "Only an unsent queued payout with no transfer reference can be returned.");
  }

  const order = await ShopOrder.findById(sub.order)
    .select("orderNumber payment.status payment.refundStatus")
    .lean();
  if (!order || order.payment?.status !== "paid" ||
      sub.status !== "delivered" || !sub.receivedAt ||
      await Dispute.exists({ subOrder: id, status: { $in: ["open", "resolving_refund"] } })) {
    throw new HttpError(409, "This payout is no longer eligible. Review its payment, delivery, refund and dispute status.");
  }

  const updated = await SubOrder.findOneAndUpdate(
    {
      _id: id,
      payoutStatus: "queued",
      payoutTransferReference: { $in: ["", null] },
      status: "delivered",
      receivedAt: { $ne: null },
    },
    { $set: { payoutStatus: "eligible" } },
    { returnDocument: "after" }
  ).lean();
  if (!updated) throw new HttpError(409, "Payout changed. Refresh the settlement queue.");

  await logAudit(req, {
    action: "seller_payout_returned_to_eligible",
    targetType: "subOrder",
    targetId: id,
    targetLabel: `Order ${order.orderNumber}`,
    reason: "Admin confirmed that no external transfer had been sent.",
    meta: {
      seller: String(sub.seller),
      sellerAmount: Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)),
      confirmedNotSent: true,
    },
  });

  res.json({ ok: true, payoutStatus: updated.payoutStatus });
});


// POST /api/admin/orders/:id/refunds — initiate a full or partial Paystack refund.
exports.initiateOrderRefund = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "order id");
  const rawAmount = String(req.body?.amount ?? "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(rawAmount)) throw new HttpError(400, "Enter a valid refund amount with no more than two decimal places.");
  const amount = Number(rawAmount);
  const targetSubOrderId = req.body?.subOrderId ? requireObjectId(req.body.subOrderId, "seller order id") : null;
  const reason = requireText(req.body?.reason, { min: 3, max: 300, label: "Refund reason" });
  const adminNote = req.body?.adminNote == null || String(req.body.adminNote).trim() === "" ? "" : requireText(String(req.body.adminNote).trim(), { min: 1, max: 500, label: "Admin note" });
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new HttpError(400, "Enter a refund amount with no more than two decimal places.");
  }
  const amountMinor = Math.round(amount * 100);
  const order = await ShopOrder.findById(id).lean();
  if (!order) throw new HttpError(404, "Order not found.");
  if (order.payment?.provider !== "paystack" || order.payment?.status !== "paid" || !order.payment?.reference) {
    throw new HttpError(409, "Only a successfully paid Paystack order can be refunded.");
  }
  const subs = await SubOrder.find({ order: id }).select("seller store subtotal sellerAmount platformFee refundedSubtotal refundedSellerAmount refundedPlatformFee payoutStatus status").lean();
  if (!targetSubOrderId) throw new HttpError(400, "Choose the cancelled seller order that this refund belongs to.");
  const targetSub = subs.find((sub) => String(sub._id) === String(targetSubOrderId));
  if (!targetSub || targetSub.status !== "cancelled") throw new HttpError(409, "Only a cancelled seller order can be refunded from this screen.");
  if (["queued", "paid"].includes(targetSub.payoutStatus)) throw new HttpError(409, "This seller order already has a payout queued or recorded. It needs manual finance review.");
  const activeRefunds = (order.refunds || []).filter((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status));
  const reservedForTarget = activeRefunds.reduce((sum, refund) => sum + (refund.sellerAllocations || [])
    .filter((allocation) => String(allocation.subOrder) === String(targetSubOrderId))
    .reduce((inner, allocation) => inner + Number(allocation.amount || 0), 0), 0);
  const targetRefundable = Math.max(0, Math.round((Number(targetSub.subtotal || 0) - Number(targetSub.refundedSubtotal || 0) - reservedForTarget) * 100) / 100);
  if (amount > targetRefundable) throw new HttpError(409, "The refund exceeds the remaining amount for this cancelled seller order.");
  const orderRefundable = Math.max(0, Number(order.grandTotal || 0) - Number(order.payment?.refundedAmount || 0) - Number(order.payment?.refundReservedAmount || 0));
  if (amount > orderRefundable) throw new HttpError(409, "The refund exceeds the remaining amount paid by the buyer.");

  const current = await ShopOrder.findOneAndUpdate(
    {
      _id: id,
      "payment.status": "paid",
      "payment.refundStatus": { $in: ["none", "failed", "pending_review", "processing", "needs_attention", "partially_refunded"] },
      refunds: { $not: { $elemMatch: { status: { $in: ["pending", "processing", "needs_attention", "pending_review"] }, "sellerAllocations.subOrder": targetSubOrderId } } },
      $expr: { $lte: [
        { $add: [
          { $ifNull: ["$payment.refundedAmount", 0] },
          { $ifNull: ["$payment.refundReservedAmount", 0] },
          amount,
        ] },
        "$grandTotal",
      ] },
    },
    {
      $inc: { "payment.refundReservedAmount": amount },
      $set: { "payment.refundStatus": "processing" },
      $push: { refunds: {
        reference: `LUM-REF-${String(id)}-${crypto.randomBytes(6).toString("hex")}`,
        amount,
        ...buildRefundAllocation({ order, subs, amount, targetSubOrderId }),
        currency: "GHS",
        status: "pending",
        reason,
        adminNote,
        initiatedBy: req.user.id,
        initiatedAt: new Date(),
        updatedAt: new Date(),
      } },
    },
    { new: true }
  );
  if (!current) throw new HttpError(409, "This order has no refundable balance, or another refund is already being processed.");

  const refund = current.refunds[current.refunds.length - 1];
  try {
    const response = await createRefund({
      transaction: String(order.payment.gatewayTransactionId || order.payment.reference),
      amount: amountMinor,
      reference: refund.reference,
      customerNote: reason,
      merchantNote: `LUMORA order ${order.orderNumber}: ${adminNote || reason}`,
    });
    const providerStatus = String(response?.status || "pending").toLowerCase().replace(/-/g, "_");
    const state = ["pending", "processing", "needs_attention", "processed", "failed"].includes(providerStatus)
      ? providerStatus
      : "processing";
    await exports.applyRefundEvent(refund.reference, state, response);
    try {
      await Notification.create({
        recipient: current.buyer,
        type: "general",
        title: "Your refund is being processed",
        message: "A refund of GHS " + amount.toFixed(2) + " for the cancelled " + (targetSub.store?.name || "seller") + " portion of order " + order.orderNumber + " has been submitted. We will notify you when Paystack confirms the money has been returned.",
        link: "/orders/" + String(id),
        isRead: false,
        relatedOrder: id,
      });
    } catch (notificationError) {
      console.error("refund submitted notification failed:", notificationError.message);
    }
    await logAudit(req, {
      action: "refund_initiated", targetType: "order", targetId: id,
      targetLabel: `Order ${order.orderNumber}`, reason,
      meta: { refundReference: refund.reference, amount, providerStatus: state },
    });
    const fresh = await ShopOrder.findById(id).select("payment refunds").lean();
    return res.status(202).json({ ok: true, refund: fresh.refunds.find((item) => item.reference === refund.reference), refundStatus: fresh.payment.refundStatus });
  } catch (error) {
    // Definite 4xx rejection means Paystack did not accept the request: release
    // the reserved amount. Network/5xx ambiguity stays reserved for reconciliation.
    if (Number(error?.statusCode) >= 400 && Number(error?.statusCode) < 500) {
      await exports.applyRefundEvent(refund.reference, "failed");
      await logAudit(req, {
        action: "refund_request_rejected", targetType: "order", targetId: id,
        targetLabel: `Order ${order.orderNumber}`, reason,
        meta: { refundReference: refund.reference, amount, statusCode: error.statusCode, error: error.message },
      });
      throw new HttpError(400, error.message || "Paystack rejected the refund request.");
    }
    // Reconcile by the unique merchant reference before flagging an ambiguous
    // timeout. This prevents a retry from creating a duplicate refund.
    try {
      const existing = await fetchRefundByReference(refund.reference);
      if (existing) {
        const state = String(existing.status || "processing").toLowerCase().replace(/-/g, "_");
        const mapped = ["pending", "processing", "needs_attention", "processed", "failed"].includes(state) ? state : "processing";
        await ShopOrder.updateOne(
          { _id: id, "refunds.reference": refund.reference },
          { $set: {
            "refunds.$.paystackRefundId": String(existing.id || ""),
            "refunds.$.status": mapped,
            "refunds.$.updatedAt": new Date(),
            "payment.refundStatus": mapped === "needs_attention" ? "needs_attention" : mapped === "failed" ? "failed" : "processing",
          } }
        );
        if (mapped === "processed" || mapped === "failed") await exports.applyRefundEvent(refund.reference, mapped, existing);
        const fresh = await ShopOrder.findById(id).select("payment refunds").lean();
        return res.status(202).json({ ok: true, reconciled: true, refund: fresh.refunds.find((item) => item.reference === refund.reference), refundStatus: fresh.payment.refundStatus });
      }
    } catch (lookupError) {
      console.error("Paystack refund reconciliation lookup failed:", lookupError.message);
    }

    // No reliable provider confirmation: keep the amount reserved and require
    // manual reconciliation. Never blindly submit a duplicate.
    await ShopOrder.updateOne(
      { _id: id, "refunds.reference": refund.reference, "refunds.status": "pending" },
      { $set: { "refunds.$.status": "needs_attention", "refunds.$.updatedAt": new Date(), "payment.refundStatus": "needs_attention" } }
    );
    await logAudit(req, {
      action: "refund_needs_attention", targetType: "order", targetId: id,
      targetLabel: `Order ${order.orderNumber}`, reason,
      meta: { refundReference: refund.reference, amount, error: error.message },
    });
    throw new HttpError(502, "Paystack's refund result could not be confirmed. The amount remains reserved; reconcile the Paystack refund before retrying.");
  }
});

// Idempotent provider event reconciliation. A refund is counted only once.
exports.applyRefundEvent = async (reference, status, providerData = {}) => {
  if (!["pending", "processing", "needs_attention", "failed", "processed"].includes(status)) return null;
  const order = await ShopOrder.findOne({ "refunds.reference": reference });
  if (!order) return null;
  const refund = order.refunds.find((item) => item.reference === reference);
  if (!refund || refund.status === "processed" || refund.status === "failed") return order;

  if (status === "pending" || status === "processing" || status === "needs_attention") {
    const localStatus = status === "needs_attention" ? "needs_attention" : status;
    await ShopOrder.updateOne(
      { _id: order._id, "refunds.reference": reference, "refunds.status": { $nin: ["processed", "failed"] } },
      { $set: {
        "refunds.$.status": localStatus,
        "refunds.$.paystackRefundId": String(providerData.id || refund.paystackRefundId || ""),
        "refunds.$.updatedAt": new Date(),
        "payment.refundStatus": localStatus === "needs_attention" ? "needs_attention" : "processing",
      } }
    );
    for (const allocation of refund.sellerAllocations || []) {
      await SubOrder.updateOne({ _id: allocation.subOrder, order: order._id }, { $set: { refundStatus: localStatus, refundReference: reference, refundAmount: Number(allocation.amount || 0), payoutStatus: "held" } });
    }
    return ShopOrder.findById(order._id);
  }

  if (status === "processed") {
    const session = await mongoose.startSession();
    const promoReleases = [];
    let updated = null;
    try {
      await session.withTransaction(async () => {
        // Claim the terminal transition and update all seller allocations in the
        // same transaction. A crash cannot leave the refund marked processed
        // while only some seller balances have been reduced.
        updated = await ShopOrder.findOneAndUpdate(
          { _id: order._id, refunds: { $elemMatch: { reference, status: { $nin: ["processed", "failed"] } } } },
          {
            $set: {
              "refunds.$.status": "processed",
              "refunds.$.paystackRefundId": String(providerData.id || refund.paystackRefundId || ""),
              "refunds.$.processedAt": new Date(),
              "refunds.$.updatedAt": new Date(),
            },
            $inc: { "payment.refundedAmount": refund.amount, "payment.refundReservedAmount": -refund.amount },
          },
          { new: true, session }
        );
        if (!updated) return;

        for (const allocation of refund.sellerAllocations || []) {
          const beforeSub = await SubOrder.findOne({ _id: allocation.subOrder, order: updated._id }).session(session).lean();
          if (!beforeSub) throw new Error("Refund allocation seller order was not found.");
          const fullSellerRefund = Number(beforeSub.refundedSubtotal || 0) + Number(allocation.amount || 0) >= Number(beforeSub.subtotal || 0) - 0.005;
          if (fullSellerRefund && beforeSub.launchPromoApplied && !beforeSub.receivedAt) {
            promoReleases.push({ seller: beforeSub.seller, order: updated._id });
          }
          const applied = await SubOrder.updateOne(
            { _id: allocation.subOrder, order: updated._id },
            {
              $inc: {
                refundedSubtotal: allocation.amount,
                refundedSellerAmount: allocation.sellerAmount,
                refundedPlatformFee: allocation.platformFee,
                sellerFeeDeduction: Number(allocation.processingFeeDeduction || 0),
              },
              $set: { payoutStatus: "held", refundStatus: fullSellerRefund ? "refunded" : "none", refundReference: reference, refundAmount: Number(allocation.amount || 0) },
            },
            { session }
          );
          if (applied.matchedCount !== 1) {
            throw new Error("A seller refund allocation references a missing seller order; refund accounting transaction rolled back.");
          }
        }

        const remaining = Math.max(0, Number(updated.payment?.amount ?? updated.grandTotal) - Number(updated.payment?.refundedAmount || 0));
        const hasActive = updated.refunds.some((item) =>
          item.reference !== reference && ["pending", "processing", "needs_attention", "pending_review"].includes(item.status)
        );
        await ShopOrder.updateOne(
          { _id: updated._id },
          { $set: {
            "payment.refundStatus": remaining <= 0.005 ? "refunded" : hasActive ? "processing" : "partially_refunded",
            ...(remaining <= 0.005 ? { "payment.status": "refunded", orderStatus: "REFUNDED" } : {}),
          } },
          { session }
        );
      });
    } finally {
      await session.endSession();
    }
    if (!updated) return ShopOrder.findById(order._id);

    for (const reservation of promoReleases) {
      try {
        const { releaseSellerLaunchOrder } = require("../services/sellerLaunchPromotion");
        await releaseSellerLaunchOrder(reservation.seller, reservation.order);
      } catch (error) {
        console.error("founding seller promotion release after full refund failed:", error.message);
      }
    }
    await refreshRefundBlockedPayouts(updated._id);
    for (const allocation of refund.sellerAllocations || []) {
      const splitDispute = await Dispute.findOne({ subOrder: allocation.subOrder, status: "resolving_split", "resolution.refundReference": reference }).select("_id").lean();
      if (splitDispute) {
        const { finalizeSplitDispute } = require("./adminDisputesController");
        await finalizeSplitDispute(splitDispute._id);
      }
    }
    const buyer = await User.findById(updated.buyer).select("name email").lean();
    if (buyer) {
      const buyerMessage = `Your refund of GHS ${refund.amount.toFixed(2)} for order ${updated.orderNumber} has been confirmed as completed by ${refund.provider === "manual" ? "LUMORA after recording the external payment reference" : "Paystack"}.`;
      try {
        await Notification.create({
          recipient: buyer._id, type: "general", title: "Refund processed",
          message: buyerMessage,
          link: `/dashboard/orders?order=${updated._id}`, isRead: false, relatedOrder: updated._id,
        });
      } catch (error) { console.error("refund notification failed:", error.message); }
      if (buyer.email) {
        await require("../utils/mailer").sendMail({
          to: buyer.email,
          subject: `Your LUMORA refund is complete · order ${updated.orderNumber}`,
          text: `Hi ${buyer.name || "there"},\n\n${buyerMessage}\n\nRefund reference: ${reference}\n\nIf the credit does not appear after your provider's normal processing time, contact LUMORA support.`,
          html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:28px;color:#20202a"><div style="font-size:12px;letter-spacing:2px;color:#7567d8;font-weight:700">LUMORA · REFUND UPDATE</div><h2>Your refund is complete</h2><p>Hi ${String(buyer.name || "there").replace(/[&<>"']/g, "")},</p><p>${buyerMessage.replace(/[&<>"']/g, "")}</p><p><strong>Refund reference:</strong> ${reference.replace(/[&<>"']/g, "")}</p><p style="color:#777;font-size:12px">If the credit does not appear after your provider's normal processing time, contact LUMORA support.</p></div>`,
        });
      }
    }
    for (const allocation of refund.sellerAllocations || []) {
      if (!allocation.seller) continue;
      const seller = await User.findById(allocation.seller).select("name email").lean();
      const sellerMessage = `A confirmed refund for order ${updated.orderNumber} reduced your seller allocation by GHS ${Number(allocation.sellerAmount || 0).toFixed(2)}. Your updated net allocation is shown in your sales details.`;
      try {
        await Notification.create({
          recipient: allocation.seller,
          type: "general",
          title: "Order refund affected your earnings",
          message: sellerMessage,
          link: `/dashboard/sales?sub=${allocation.subOrder}`,
          isRead: false,
          relatedOrder: updated._id,
        });
      } catch (error) { console.error("seller refund notification failed:", error.message); }
      if (seller?.email) {
        await require("../utils/mailer").sendMail({
          to: seller.email,
          subject: `LUMORA refund update · order ${updated.orderNumber}`,
          text: `Hi ${seller.name || "Seller"},\n\n${sellerMessage}\n\nLUMORA`,
          html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:28px;color:#20202a"><h2>Refund completed</h2><p>Hi ${String(seller.name || "Seller").replace(/[&<>"']/g, "")},</p><p>${sellerMessage.replace(/[&<>"']/g, "")}</p></div>`,
        });
      }
    }
    return ShopOrder.findById(updated._id);
  }

  if (status === "failed") {
    const updated = await ShopOrder.findOneAndUpdate(
      { _id: order._id, refunds: { $elemMatch: { reference, status: { $nin: ["processed", "failed"] } } } },
      {
        $set: { "refunds.$.status": "failed", "refunds.$.updatedAt": new Date() },
        $inc: { "payment.refundReservedAmount": -refund.amount },
      },
      { new: true }
    );
    if (!updated) return ShopOrder.findById(order._id);
    for (const allocation of refund.sellerAllocations || []) {
      await SubOrder.updateOne({ _id: allocation.subOrder, order: order._id }, { $set: { refundStatus: "failed", refundReference: reference, refundAmount: Number(allocation.amount || 0) } });
    }
    // A failed split refund stays locked and resolving. Starter mode can replace
    // the failed Paystack refund with a verified external refund reference; only
    // then is the split finalized and the seller share released.
    const active = updated.refunds.some((item) => ["pending", "processing", "needs_attention", "pending_review"].includes(item.status));
    const remainingRefundable = Number(updated.payment?.amount ?? updated.grandTotal) - Number(updated.payment?.refundedAmount || 0);
    await ShopOrder.updateOne(
      { _id: updated._id },
      { $set: { "payment.refundStatus": active ? "processing" : Number(updated.payment?.refundedAmount || 0) > 0 ? "partially_refunded" : "failed" } }
    );
    if (remainingRefundable > 0 && !active) await refreshRefundBlockedPayouts(updated._id);
    const buyer = await User.findById(updated.buyer).select("_id").lean();
    if (buyer) {
      try {
        await Notification.create({
          recipient: buyer._id, type: "general", title: "Refund update",
          message: `Paystack could not complete the refund of GHS ${refund.amount.toFixed(2)} for order ${updated.orderNumber}. Please contact LUMORA support if you need help.`,
          link: `/dashboard/orders?order=${updated._id}`, isRead: false, relatedOrder: updated._id,
        });
      } catch (error) { console.error("refund notification failed:", error.message); }
    }
    return ShopOrder.findById(updated._id);
  }
  return order;
};


// GET /api/admin/refund-banks — active Ghana bank directory for Paystack refund retry.
exports.listRefundBanks = asyncHandler(async (_req, res) => {
  const banks = await listRefundBanks();
  res.json({ banks });
});

// POST /api/admin/orders/:id/refunds/:refundReference/retry
// Retry only a Paystack refund that requires customer bank details.

/** Refresh one existing refund from Paystack; never creates or retries a refund. */
exports.reconcileOrderRefund = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "order id");
  const refundReference = requireText(req.params.refundReference, { min: 8, max: 120, label: "Refund reference" });
  const order = await ShopOrder.findById(id);
  if (!order) throw new HttpError(404, "Order not found.");
  const refund = order.refunds.find((item) => item.reference === refundReference);
  if (!refund) throw new HttpError(404, "LUMORA refund record not found.");
  if (["processed", "failed"].includes(refund.status)) {
    return res.json({ ok: true, reconciled: true, refund, refundStatus: order.payment?.refundStatus });
  }
  let providerRefund = refund.paystackRefundId ? await fetchRefundById(refund.paystackRefundId) : null;
  if (!providerRefund) providerRefund = await fetchRefundByReference(refundReference);
  if (!providerRefund) {
    const providerRefunds = await fetchRefundsForTransaction(order.payment?.reference || "");
    const matches = providerRefunds.filter((item) => {
      const txReference = typeof item.transaction === "object" ? item.transaction?.reference : item.transaction_reference;
      return Math.round(Number(item.amount || 0)) === Math.round(Number(refund.amount) * 100) &&
        (!txReference || String(txReference) === String(order.payment?.reference));
    });
    if (matches.length === 1) providerRefund = matches[0];
    else if (matches.length > 1) throw new HttpError(409, "Paystack returned multiple refunds for this transaction and amount. A refund ID is needed to safely identify the correct one.");
  }
  if (!providerRefund) throw new HttpError(404, "Paystack could not find this refund using its refund ID or original transaction. No LUMORA records were changed.");
  if (Number(providerRefund.amount) !== Math.round(Number(refund.amount) * 100)) {
    throw new HttpError(409, "The Paystack refund amount does not match the LUMORA refund record.");
  }
  const providerStatus = String(providerRefund.status || "").toLowerCase().replace(/-/g, "_");
  const mapped = ["pending", "processing", "needs_attention", "processed", "failed"].includes(providerStatus) ? providerStatus : null;
  if (!mapped) throw new HttpError(409, "Paystack returned an unsupported refund status: " + (providerStatus || "unknown") + ".");
  await exports.applyRefundEvent(refundReference, mapped, providerRefund);
  const fresh = await ShopOrder.findById(id).select("payment refunds").lean();
  const current = fresh.refunds.find((item) => item.reference === refundReference);
  await logAudit(req, {
    action: "refund_reconciled_with_paystack", targetType: "order", targetId: id,
    targetLabel: "Order " + order.orderNumber, reason: "Refund status refreshed from Paystack.",
    meta: { refundReference, paystackRefundId: String(providerRefund.id || ""), providerStatus: mapped, amount: refund.amount },
  });
  res.json({ ok: true, reconciled: true, refund: current, refundStatus: fresh.payment.refundStatus });
});

exports.retryOrderRefund = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "order id");
  const refundReference = requireText(req.params.refundReference, { min: 8, max: 120, label: "Refund reference" });
  const accountNumber = String(req.body?.accountNumber || "").replace(/\s/g, "");
  const bankId = String(req.body?.bankId || "").trim();
  if (!/^\d{6,20}$/.test(accountNumber)) throw new HttpError(400, "Enter a valid bank account number.");
  if (!/^\d{1,10}$/.test(bankId)) throw new HttpError(400, "Choose a valid bank.");

  const order = await ShopOrder.findById(id);
  if (!order) throw new HttpError(404, "Order not found.");
  const refund = order.refunds.find((item) => item.reference === refundReference);
  if (!refund) throw new HttpError(404, "Refund record not found.");
  if (refund.status !== "needs_attention" || !refund.paystackRefundId) {
    throw new HttpError(409, "Only a refund marked as needing attention with a Paystack refund ID can be retried.");
  }

  // Atomically claim the retry so two admins cannot submit the same Paystack
  // refund twice from separate dashboard sessions.
  const bank = await listRefundBanks();
  const selectedBank = bank.find((item) => String(item.id) === bankId);
  if (!selectedBank?.code) throw new HttpError(400, "The selected bank is not available for Ghana refunds.");
  const resolved = await resolveBankAccount({ accountNumber, bankCode: selectedBank.code });

  const claimed = await ShopOrder.findOneAndUpdate(
    {
      _id: id,
      refunds: { $elemMatch: { reference: refundReference, status: "needs_attention", paystackRefundId: refund.paystackRefundId } },
    },
    { $set: { "refunds.$.status": "processing", "refunds.$.updatedAt": new Date(), "payment.refundStatus": "processing" } },
    { new: true }
  );
  if (!claimed) throw new HttpError(409, "This refund retry is already being processed. Refresh before trying again.");

  try {
    const response = await retryRefund({
      refundId: Number(refund.paystackRefundId),
      currency: "GHS",
      accountNumber: resolved.accountNumber,
      bankId,
    });
    const providerStatus = String(response?.status || "processing").toLowerCase().replace(/-/g, "_");
    const state = ["pending", "processing", "needs_attention", "processed", "failed"].includes(providerStatus)
      ? providerStatus
      : "processing";
    await exports.applyRefundEvent(refundReference, state, response);
    await logAudit(req, {
      action: "refund_retry_submitted", targetType: "order", targetId: id,
      targetLabel: `Order ${order.orderNumber}`,
      reason: "Customer bank details supplied for Paystack refund retry",
      meta: { refundReference, paystackRefundId: refund.paystackRefundId, providerStatus: state, bankName: selectedBank.name },
    });
    const fresh = await ShopOrder.findById(id).select("payment refunds").lean();
    res.status(202).json({
      ok: true,
      refund: fresh.refunds.find((item) => item.reference === refundReference),
      refundStatus: fresh.payment.refundStatus,
    });
  } catch (error) {
    // Do not automatically repeat an ambiguous provider request.
    await ShopOrder.updateOne(
      { _id: id, "refunds.reference": refundReference, "refunds.status": "processing" },
      { $set: { "refunds.$.status": "needs_attention", "refunds.$.updatedAt": new Date(), "payment.refundStatus": "needs_attention" } }
    );
    throw error;
  }
});



exports.recordManualRefundPaid = asyncHandler(async (req, res) => {
  if (getPayoutMode() !== PAYOUT_MODES.STARTER_PIN) throw new HttpError(409, "Manual refund fallback is only available in STARTER_PIN mode.");
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new HttpError(400, "Invalid order id.");
  const paystackRefundReference = String(req.body?.refundReference || "").trim();
  const manualReference = String(req.body?.manualReference || "").trim();
  const note = String(req.body?.note || "").trim();
  if (!paystackRefundReference || paystackRefundReference.length > 120) throw new HttpError(400, "Choose the failed Paystack refund to replace.");
  if (!/^[A-Za-z0-9_-]{4,120}$/.test(manualReference)) throw new HttpError(400, "Enter a valid MoMo or bank refund reference.");
  if (note.length < 3 || note.length > 500) throw new HttpError(400, "Add a short note confirming the external refund.");

  const order = await ShopOrder.findById(id).lean();
  if (!order || !["paid", "partially_refunded"].includes(order.payment?.status)) throw new HttpError(409, "This order is not eligible for a manual refund.");
  const failedRefund = (order.refunds || []).find((item) => item.reference === paystackRefundReference && item.status === "failed" && (item.provider || "paystack") === "paystack");
  if (!failedRefund) throw new HttpError(409, "Only a confirmed failed Paystack refund can be replaced manually.");
  if ((order.refunds || []).some((item) => item.replacesReference === paystackRefundReference)) throw new HttpError(409, "This failed Paystack refund already has a manual replacement recorded.");
  const affectedSubOrders = new Set((failedRefund.sellerAllocations || []).map((allocation) => String(allocation.subOrder)));
  const activeRefundForSameSeller = (order.refunds || []).some((item) =>
    ["pending", "processing", "needs_attention", "pending_review"].includes(item.status) &&
    (item.sellerAllocations || []).some((allocation) => affectedSubOrders.has(String(allocation.subOrder)))
  );
  if (activeRefundForSameSeller) throw new HttpError(409, "A refund for the same seller allocation is still active. Reconcile it before recording a manual refund.");
  const availableRefundBalance = Number(order.payment?.amount ?? order.grandTotal ?? 0) -
    Number(order.payment?.refundedAmount || 0) - Number(order.payment?.refundReservedAmount || 0);
  if (failedRefund.amount > availableRefundBalance + 0.005) throw new HttpError(409, "The manual refund exceeds the remaining refundable transaction amount.");
  const [duplicateRefund, duplicatePayout] = await Promise.all([
    ShopOrder.exists({ "refunds.manualReference": manualReference }),
    SubOrder.exists({ payoutTransferReference: manualReference }),
  ]);
  if (duplicateRefund || duplicatePayout) throw new HttpError(409, "That external transaction reference has already been recorded.");

  const manualRefundReference = "LUM-MANUAL-REFUND-" + crypto.randomBytes(8).toString("hex");
  const now = new Date();
  const manualRefund = {
    reference: manualRefundReference,
    provider: "manual",
    manualReference,
    replacesReference: paystackRefundReference,
    manualRecordedBy: req.user.id,
    manualRecordedAt: now,
    amount: Number(failedRefund.amount),
    sellerAllocations: (failedRefund.sellerAllocations || []).map((allocation) => ({
      subOrder: allocation.subOrder,
      seller: allocation.seller,
      storeName: allocation.storeName,
      amount: Number(allocation.amount || 0),
      sellerAmount: Number(allocation.sellerAmount || 0),
      platformFee: Number(allocation.platformFee || 0),
      processingFeeDeduction: Number(allocation.processingFeeDeduction || 0),
    })),
    deliveryAmount: Number(failedRefund.deliveryAmount || 0),
    processingFeeAmount: Number(failedRefund.processingFeeAmount || 0),
    currency: "GHS",
    status: "processing",
    reason: String(failedRefund.reason || "Manual Starter-mode refund").slice(0, 300),
    adminNote: note,
    initiatedBy: req.user.id,
    initiatedAt: now,
    updatedAt: now,
  };

  const inserted = await ShopOrder.findOneAndUpdate(
    { _id: order._id, refunds: { $elemMatch: { reference: paystackRefundReference, status: "failed" } } },
    { $push: { refunds: manualRefund }, $inc: { "payment.refundReservedAmount": manualRefund.amount } },
    { returnDocument: "after" }
  ).lean();
  if (!inserted) throw new HttpError(409, "The failed refund changed. Refresh the order and try again.");

  for (const allocation of manualRefund.sellerAllocations) {
    await Dispute.updateOne(
      { subOrder: allocation.subOrder, status: "resolving_split", "resolution.refundReference": paystackRefundReference },
      { $set: { "resolution.refundReference": manualRefundReference } }
    );
  }
  await exports.applyRefundEvent(manualRefundReference, "processed", { provider: "manual", manualReference });
  await logAudit(req, {
    action: "manual_refund_recorded",
    targetType: "order",
    targetId: order._id,
    targetLabel: order.orderNumber,
    reason: note,
    meta: { failedPaystackRefundReference: paystackRefundReference, manualReference, amount: manualRefund.amount },
  });
  const latest = await ShopOrder.findById(order._id).lean();
  const recorded = (latest?.refunds || []).find((item) => item.reference === manualRefundReference);
  return res.json({ ok: true, refund: recorded, message: "Manual refund recorded and applied to the order ledger." });
});
