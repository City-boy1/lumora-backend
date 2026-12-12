const User = require("../models/user");
const Store = require("../models/store");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const { asyncHandler, oneOf, parsePage, optionalQueryText, escapeRegex, requireObjectId, HttpError } = require("../utils/validate");

const PAGE_SIZE = 25;

// Admin directory. Explicit field selection prevents passwords, tokens and encrypted payout data leaving MongoDB.
exports.listUsers = asyncHandler(async (req, res) => {
  const role = oneOf(req.query.role, ["buyer", "seller", "admin"], "role");
  const search = optionalQueryText(req.query.search, { max: 80, label: "search" });
  const page = parsePage(req.query.page);
  const filter = { deletedAt: { $exists: false } };
  if (role) filter.role = role;
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }
  const [users, total, counts] = await Promise.all([
    User.find(filter).select("name email role avatar phone sellerSince createdAt").sort({ createdAt: -1, _id: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
    User.countDocuments(filter),
    User.aggregate([{ $match: { deletedAt: { $exists: false } } }, { $group: { _id: "$role", count: { $sum: 1 } } }]),
  ]);
  const ids = users.map((u) => u._id);
  const [stores, orderStats] = await Promise.all([
    Store.find({ owner: { $in: ids } }).select("owner name status logo suspensionReason suspendedAt createdAt").lean(),
    SubOrder.aggregate([{ $match: { $or: [{ seller: { $in: ids } }, { buyer: { $in: ids } }] } }, { $group: { _id: { $cond: [{ $in: ["$seller", ids] }, "$seller", "$buyer"] }, orders: { $sum: 1 } } }]),
  ]);
  const storeByOwner = new Map(stores.map((s) => [String(s.owner), s]));
  const ordersByUser = new Map(orderStats.map((s) => [String(s._id), s.orders]));
  res.json({
    users: users.map((u) => { const store = storeByOwner.get(String(u._id)) || null; return { ...u, store, accountStatus: store?.status === "suspended" ? "suspended" : "active", orderCount: ordersByUser.get(String(u._id)) || 0 }; }),
    counts: Object.fromEntries(counts.map((c) => [c._id, c.count])),
    total, page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
  });
});

exports.getUserDetail = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "user id");
  const user = await User.findOne({ _id: id, deletedAt: { $exists: false } })
    .select("name email role avatar phone address bio sellerSince sellerTermsAcceptedAt createdAt updatedAt").lean();
  if (!user) throw new HttpError(404, "User not found");
  const [store, purchases, sales, destination] = await Promise.all([
    Store.findOne({ owner: id }).select("name description logo address status suspensionReason suspendedAt createdAt updatedAt").lean(),
    ShopOrder.find({ buyer: id }).select("orderNumber grandTotal itemsTotal deliveryFee payment.status payment.method payment.reference payment.paidAt createdAt").sort({ createdAt: -1 }).limit(20).lean(),
    SubOrder.find({ seller: id }).select("order store items subtotal platformFee sellerAmount refundedSellerAmount status timeline payoutStatus payoutTransferStatus payoutTransferReference payoutTransferFailureReason payoutPaidAt receivedAt createdAt").populate("order", "orderNumber payment.status").sort({ createdAt: -1 }).limit(20).lean(),
    SellerPayoutDestination.findOne({ seller: id }).select("method providerName accountLast4 status ownershipMatchStatus recipientRegistrationStatus providerVerifiedAt verificationMethod manualReviewStatus reviewedAt reviewReason verificationFailureReason updatedBySellerAt").lean(),
  ]);
  res.json({
    user, store,
    purchases: purchases.map((o) => ({ id: o._id, orderNumber: o.orderNumber, total: o.grandTotal, itemsTotal: o.itemsTotal || 0, deliveryFee: o.deliveryFee || 0, paymentMethod: o.payment?.method || "", paymentReference: o.payment?.reference || "", paymentStatus: o.payment?.status || "unknown", paidAt: o.payment?.paidAt || null, createdAt: o.createdAt })),
    sales: sales.map((s) => ({ id: s._id, orderNumber: s.order?.orderNumber || "", store: s.store?.name || "", items: s.items || [], subtotal: s.subtotal, platformFee: s.platformFee || 0, sellerAmount: s.sellerAmount, refundedSellerAmount: s.refundedSellerAmount || 0, orderStatus: s.status, timeline: s.timeline || [], payoutStatus: s.payoutStatus, transferStatus: s.payoutTransferStatus, transferReference: s.payoutTransferReference || "", transferFailureReason: s.payoutTransferFailureReason || "", receivedAt: s.receivedAt || null, paidAt: s.payoutPaidAt, createdAt: s.createdAt })),
    payoutDestination: destination,
  });
});
