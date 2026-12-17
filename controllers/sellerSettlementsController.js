const mongoose = require("mongoose");
const SubOrder = require("../models/subOrder");
const ShopOrder = require("../models/shopOrder");
const { getSellerLaunchPromotion } = require("../services/sellerLaunchPromotion");
const { asyncHandler, HttpError } = require("../utils/validate");

exports.listMySettlements = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 15));
  const status = String(req.query.status || "").trim();
  const allowed = ["not_ready", "held", "eligible", "queued", "paid"];
  if (status && !allowed.includes(status)) throw new HttpError(400, "Invalid settlement status.");

  const filter = { seller: req.user.id };
  if (status) filter.payoutStatus = status;

  const [rows, total, totals] = await Promise.all([
    SubOrder.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select("order createdAt subtotal sellerAmount platformFee commissionBeforePromo launchPromoApplied launchPromoDiscount refundedSubtotal refundedSellerAmount refundedPlatformFee sellerFeeDeduction refundStatus refundReference refundAmount payoutStatus payoutTransferReference payoutTransferStatus payoutTransferFailureReason payoutPaidAt status deliveredAt receivedAt receivedBy autoReceivedAt")
      .populate({ path: "order", select: "orderNumber payment.status payment.refundStatus payment.commissionBps" })
      .lean(),
    SubOrder.countDocuments(filter),
    SubOrder.aggregate([
      { $match: { seller: new mongoose.Types.ObjectId(req.user.id) } },
      { $group: {
        _id: "$payoutStatus",
        count: { $sum: 1 },
        gross: { $sum: { $ifNull: ["$sellerAmount", 0] } },
        refunded: { $sum: { $ifNull: ["$refundedSellerAmount", 0] } },
        net: { $sum: { $max: [0, { $subtract: [{ $subtract: [{ $ifNull: ["$sellerAmount", 0] }, { $ifNull: ["$refundedSellerAmount", 0] }] }, { $ifNull: ["$sellerFeeDeduction", 0] }] }] } },
      } },
    ]),
  ]);

  const promotion = await getSellerLaunchPromotion(req.user.id);
  const summary = Object.fromEntries(allowed.map((key) => [key, { count: 0, gross: 0, refunded: 0, net: 0 }]));
  for (const item of totals) summary[item._id] = {
    count: item.count,
    gross: Number(item.gross || 0),
    refunded: Number(item.refunded || 0),
    net: Number(item.net || 0),
  };

  res.json({
    summary,
    promotion,
    settlements: rows.map((s) => ({
      id: String(s._id),
      orderNumber: s.order?.orderNumber || "—",
      createdAt: s.createdAt,
      subtotal: Number(s.subtotal || 0),
      commissionBps: Number(s.subtotal || 0) > 0 ? Math.round(Number(s.platformFee || 0) / Number(s.subtotal) * 10000) : 0,
      platformFee: Number(s.platformFee || 0),
      commissionBeforePromo: Number(s.commissionBeforePromo || s.platformFee || 0),
      launchPromoApplied: !!s.launchPromoApplied,
      launchPromoDiscount: Number(s.launchPromoDiscount || 0),
      sellerGross: Number(s.sellerAmount || 0),
      refundedSellerAmount: Number(s.refundedSellerAmount || 0),
      refundStatus: s.refundStatus || "none",
      refundReference: s.refundReference || "",
      refundAmount: Number(s.refundAmount || 0),
      sellerFeeDeduction: Number(s.sellerFeeDeduction || 0),
      sellerNet: Math.max(0, Number(s.sellerAmount || 0) - Number(s.refundedSellerAmount || 0) - Number(s.sellerFeeDeduction || 0)),
      payoutStatus: s.payoutStatus || "not_ready",
      orderStatus: s.status,
      paymentStatus: s.order?.payment?.status || "unknown",
      refundStatus: s.order?.payment?.refundStatus || "none",
      deliveredAt: s.deliveredAt || null,
      receivedAt: s.receivedAt || null,
      receivedBy: s.receivedBy || null,
      autoReceivedAt: s.autoReceivedAt || null,
      payoutPaidAt: s.payoutPaidAt || null,
      transferReference: s.payoutTransferReference || "",
      transferStatus: s.payoutTransferStatus || "not_started",
      transferFailureReason: s.payoutTransferFailureReason || "",
    })),
    pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
  });
});
