const mongoose = require("mongoose");
const crypto = require("crypto");
const Product = require("../models/product");
const Store = require("../models/store");
const User = require("../models/user");
const ShoppingCart = require("../models/cart");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const Dispute = require("../models/dispute");
const { notifyDisputeOpened } = require("../utils/disputeNotify");
const { saveDisputePhotos, deleteDisputePhotos } = require("../middleware/uploadDisputePhotos");
const { getHiddenSellerIds } = require("../utils/visibility");
const { startPayment, createReference } = require("../services/paymentService");
const { calculateBuyerProcessingFee } = require("../services/paystackFee");
const { COMMISSION_POLICY_VERSION, calculateProgressiveCommission } = require("../services/commissionPolicy");
const { reserveSellerLaunchOrder, releaseSellerLaunchOrder, applyLaunchPromoToItems, CAMPAIGN_KEY } = require("../services/sellerLaunchPromotion");
const { notifyCancelled } = require("../utils/orderNotify");
const { notifyLowStock } = require("../utils/stockNotify");
const { HttpError, asyncHandler } = require("../utils/validate");
const { hasCartPriceChanged } = require("../utils/cartPricing");
const { cancelSubOrder: cancelSubOrderNow } = require("../services/cancelService");
const { logAudit } = require("../utils/audit");
const { BUYER_REASONS, resolveReason, shapeCancelRequest } = require("../utils/cancelReasons");
const { notifyCancelRequest } = require("../utils/cancelNotify");

const REGIONS = [
  "Greater Accra", "Ashanti", "Central", "Eastern", "Western", "Western North", "Volta", "Oti",
  "Northern", "Savannah", "North East", "Upper East", "Upper West", "Bono", "Bono East", "Ahafo",
];
const PHONE_RE = /^(\+233|0)\d{9}$/;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const money = (n) => Math.round(n * 100) / 100;
const quiet = (p) => Promise.resolve(p).catch((e) => console.error(e));

function makeOrderNumber() {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  let s = "";
  for (const b of crypto.randomBytes(6)) s += ALPHABET[b % ALPHABET.length];
  return `LUM-${ymd}-${s}`;
}

function text(v, min, max, label, optional = false) {
  const s = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "";
  if (!s && optional) return "";
  if (typeof v !== "string" || s.length < min || s.length > max) {
    throw new HttpError(400, `${label} must be ${min} to ${max} characters`);
  }
  return s;
}

function parseInput(body) {
  const b = body && typeof body === "object" ? body : {};

  const key = typeof b.idempotencyKey === "string" ? b.idempotencyKey.trim() : "";
  if (key.length < 8 || key.length > 100) {
    throw new HttpError(400, "Missing order key. Refresh the page and try again.");
  }

  const a = b.address && typeof b.address === "object" ? b.address : {};
  if (!REGIONS.includes(a.region)) throw new HttpError(400, "Choose a valid region");
  const address = {
    fullName: text(a.fullName, 2, 80, "Full name"),
    region: a.region,
    city: text(a.city, 1, 80, "Town or city"),
    line1: text(a.line1, 5, 200, "Address"),
    notes: text(a.notes, 0, 300, "Delivery notes", true),
  };

  const phone = typeof b.phone === "string" ? b.phone.replace(/\s/g, "") : "";
  if (!PHONE_RE.test(phone)) throw new HttpError(400, "Enter a valid Ghana phone number");

  const p = b.payment && typeof b.payment === "object" ? b.payment : {};
  if (p.method !== "mobile_money" && p.method !== "card") {
    throw new HttpError(400, "Choose a payment method");
  }
  // Paystack's hosted checkout collects the actual Mobile Money provider and number.
  // Do not collect these details here and silently ignore them.

  return { key, address, phone, payment: p };
}

// Attach each sub-order's newest dispute (if any) so the buyer sees its status
async function attachDisputes(subs) {
  if (!subs.length) return subs;
  const rows = await Dispute.find({ subOrder: { $in: subs.map((s) => s._id) } })
    .sort({ createdAt: -1 })
    .select("subOrder status adminNote resolution")
    .lean();
  const newest = new Map();
  for (const r of rows) if (!newest.has(String(r.subOrder))) newest.set(String(r.subOrder), r);
  for (const s of subs) s.dispute = newest.get(String(s._id)) || null;
  return subs;
}

/* ---------- response shaping ---------- */

const shapeSub = (s) => ({
  _id: s._id,
  store: { _id: s.store?._id, name: s.store?.name, logo: s.store?.logo || "" },
  status: s.status,
  cancelledByRole: s.cancelledByRole || null,
  cancelledBy: s.cancelledBy ? {
    id: String(s.cancelledBy._id || s.cancelledBy),
    name: s.cancelledBy.name || "",
    email: s.cancelledBy.email || "",
    role: s.cancelledByRole || "unknown",
  } : null,
  cancelledAt: [...(s.timeline || [])].reverse().find((t) => t.status === "cancelled")?.at || null,
  cancellationReason: [...(s.timeline || [])].reverse().find((t) => t.status === "cancelled")?.note || "",
  subtotal: s.subtotal,
  items: (s.items || []).map((i) => ({
    product: i.product, title: i.title, image: i.image, color: i.color, size: i.size,
    unitPrice: i.unitPrice, quantity: i.quantity, lineTotal: i.lineTotal,
  })),
  timeline: (s.timeline || []).map((t) => ({ status: t.status, at: t.at, note: t.note })),
  deliveredAt: s.deliveredAt || null,
  receivedAt: s.receivedAt || null,
  receivedBy: s.receivedBy || null,
  payoutStatus: s.payoutStatus || "not_ready",
  refundStatus: s.refundStatus || "none",
  refundAmount: Number(s.refundAmount || 0),
  refundReference: s.refundReference || "",
  payoutTransferStatus: s.payoutTransferStatus || "not_started",
  payoutPaidAt: s.payoutPaidAt || null,
    cancelRequest: shapeCancelRequest(s.cancelRequest),
  dispute: s.dispute ? { status: s.dispute.status, adminNote: s.dispute.adminNote || "", resolution: s.dispute.resolution || null } : null,
});

function deriveStatus(subs) {
  const live = subs.filter((s) => s.status !== "cancelled");
  if (live.length === 0) return "cancelled";
  const delivered = live.filter((s) => s.status === "delivered").length;
  if (delivered === live.length) return "completed";
  if (delivered > 0) return "partially_delivered";
  return "in_progress";
}

function shapeOrder(o, subs) {
  return {
    _id: o._id,
    orderNumber: o.orderNumber,
    orderStatus: o.orderStatus || "PENDING_PAYMENT",
    createdAt: o.createdAt,
    address: o.address,
    phone: o.phone,
    itemsTotal: o.itemsTotal,
    deliveryFee: o.deliveryFee,
    grandTotal: o.grandTotal,
    payment: o.payment ? {
      provider: o.payment.provider,
      method: o.payment.method,
      network: o.payment.network,
      status: o.payment.status,
      reference: o.payment.reference,
      amount: o.payment.amount,
      baseAmount: o.payment.baseAmount,
      processingFee: o.payment.processingFee,
      processingFeeRateBps: o.payment.processingFeeRateBps,
      currency: o.payment.currency,
      paidAt: o.payment.paidAt,
      channel: o.payment.channel,
      refundStatus: o.payment.refundStatus,
      refundedAmount: Number(o.payment.refundedAmount || 0),
      refundReservedAmount: Number(o.payment.refundReservedAmount || 0),
      initializationStatus: o.payment.initializationStatus,
    } : null,
    refunds: (o.refunds || []).map((refund) => ({
      reference: refund.reference,
      amount: Number(refund.amount || 0),
      status: refund.status,
      reason: refund.reason || "",
      initiatedAt: refund.initiatedAt || null,
      processedAt: refund.processedAt || null,
      sellerAllocations: (refund.sellerAllocations || []).map((allocation) => ({
        storeName: allocation.storeName || "Store",
        amount: Number(allocation.amount || 0),
      })),
      deliveryAmount: Number(refund.deliveryAmount || 0),
    })),
    status: deriveStatus(subs),
    subOrders: subs.map((sub) => ({
      ...shapeSub(sub),
      refundRecords: (o.refunds || []).filter((refund) =>
        (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id))
      ).map((refund) => ({
        reference: refund.reference,
        amount: Number(refund.amount || 0),
        status: refund.status,
        reason: refund.reason || "",
        initiatedAt: refund.initiatedAt || null,
        processedAt: refund.processedAt || null,
        buyerRefundAmount: (refund.sellerAllocations || []).filter((allocation) => String(allocation.subOrder) === String(sub._id)).reduce((sum, allocation) => sum + Number(allocation.amount || 0), 0),
      })),
    })),
  };
}

async function fullOrder(orderLean) {
  const subs = await attachDisputes(await SubOrder.find({ order: orderLean._id }).populate("cancelledBy", "name email").sort({ createdAt: 1 }).lean());
  return shapeOrder(orderLean, subs);
}

/* ---------- POST /api/orders ---------- */

exports.createOrder = asyncHandler(async (req, res) => {
  const buyerId = req.user.id;
  const input = parseInput(req.body);

  // Same key from the same buyer = same order (double click, retry)
  const existing = await ShopOrder.findOne({ buyer: buyerId, idempotencyKey: input.key }).lean();
  if (existing) {
    const paymentStatus = String(existing.payment?.status || "pending");
    if (!["pending", "paid"].includes(paymentStatus)) {
      throw new HttpError(409, "This checkout has already ended. Return to your cart and start a new order.");
    }
    const persistedSubOrders = await SubOrder.countDocuments({ order: existing._id });
    if (persistedSubOrders < (existing.subOrders || []).length) {
      throw new HttpError(409, "Your order is still being prepared. Wait a moment and retry; do not submit another payment.");
    }
    const shaped = await fullOrder(existing);
    return res.status(200).json({
      order: shaped,
      authorizationUrl: paymentStatus === "pending" ? existing.payment?.authorizationUrl || "" : "",
      paymentStatus,
      paymentInitializationStatus: existing.payment?.initializationStatus || "failed",
    });
  }

  // 1. The cart comes from the database, never from the request
  const cart = await ShoppingCart.findOne({ user: buyerId }).lean();
  const lines = cart?.lines || [];
  if (lines.length === 0) throw new HttpError(400, "Your cart is empty");

  // 2. Current product data and prices
  const hidden = await getHiddenSellerIds();
  const ids = [...new Set(lines.map((l) => String(l.productId)))];
  const products = await Product.find({
    _id: { $in: ids },
    reviewStatus: "approved",
    createdBy: { $nin: hidden },
  }).lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));

  const merged = new Map();
  const problems = new Set();

  for (const l of lines) {
    const p = byId.get(String(l.productId));
    if (!p) { problems.add("An item in your cart is no longer available."); continue; }

    // 3. Block sellers buying their own products
    if (String(p.createdBy) === String(buyerId)) {
      throw new HttpError(400, `You can't buy your own product (${p.title}). Remove it from your cart.`);
    }

    const variants = p.variants || [];
    const v = l.variantId
      ? variants.find((x) => String(x._id) === String(l.variantId))
      : (() => {
          const matches = variants.filter((x) => (x.color || "") === (l.color || "") && (x.size || "") === (l.size || ""));
          return matches.length === 1 ? matches[0] : null;
        })();
    if (!v) { problems.add(`${p.title} is no longer available in that option.`); continue; }

    // The buyer must explicitly accept a changed price in the cart before
    // checkout. This second check closes the race between cart resolution and
    // order creation so a seller price edit cannot silently increase the charge.
    if (hasCartPriceChanged(l.priceAtSelection, v.price)) {
      problems.add(`${p.title}'s price has changed. Review and accept the updated price in your cart.`);
      continue;
    }

    const key = `${p._id}|${v._id}`;
    const entry = merged.get(key) || { p, v, quantity: 0 };
    entry.quantity += Math.max(1, Math.floor(Number(l.quantity)) || 1);
    merged.set(key, entry);
  }

  for (const { p, v, quantity } of merged.values()) {
    if (quantity > v.stock) {
      problems.add(v.stock > 0 ? `${p.title} only has ${v.stock} left.` : `${p.title} is sold out.`);
    }
  }
  if (problems.size) {
    throw new HttpError(409, `${[...problems].join(" ")} Please review your cart.`);
  }

  // 4. Group by seller, with snapshots. A live seller must still have
  // confirmed payout details at the final checkout boundary; legacy approved
  // products cannot bypass the onboarding rule if a destination was removed.
  const sellerIds = [...new Set([...merged.values()].map((m) => String(m.p.createdBy)))];
  const [stores, users] = await Promise.all([
    Store.find({ owner: { $in: sellerIds } }).select("owner name logo").lean(),
    User.find({ _id: { $in: sellerIds } }).select("name role").lean(),
  ]);
  const sellerOwnerIds = users.filter((owner) => owner.role !== "admin").map((owner) => owner._id);
  const confirmedDestinations = sellerOwnerIds.length
    ? await SellerPayoutDestination.find({
        seller: { $in: sellerOwnerIds },
        status: "confirmed",
        sellerConfirmedAt: { $ne: null },
      }).select("seller").lean()
    : [];
  const confirmedSellerIds = new Set(confirmedDestinations.map((destination) => String(destination.seller)));
  const foundOwnerIds = new Set(users.map((owner) => String(owner._id)));
  const missingPayoutOwners = [...sellerOwnerIds.filter((ownerId) => !confirmedSellerIds.has(String(ownerId))), ...sellerIds.filter((ownerId) => !foundOwnerIds.has(String(ownerId)))];
  if (missingPayoutOwners.length) {
    const missingStores = stores.filter((store) => missingPayoutOwners.includes(String(store.owner))).map((store) => store.name);
    const sellerLabel = missingStores.length ? missingStores.join(", ") : "One or more sellers";
    throw new HttpError(409, sellerLabel + " must confirm payout details before this order can be placed. Remove the affected item(s) or try again later.");
  }

  const storeBy = new Map(stores.map((s) => [String(s.owner), s]));
  const nameBy = new Map(users.map((u) => [String(u._id), u.name]));

  const orderId = new mongoose.Types.ObjectId();
  const groups = new Map();
  for (const { p, v, quantity } of merged.values()) {
    const sid = String(p.createdBy);
    if (!groups.has(sid)) {
      const st = storeBy.get(sid);
      groups.set(sid, {
        id: new mongoose.Types.ObjectId(),
        sellerId: sid,
        store: {
          _id: st?._id || sid,
          name: st?.name || nameBy.get(sid) || "Seller",
          logo: st?.logo || "",
        },
        items: [],
      });
    }
    const lineTotal = money(v.price * quantity);
    // The agreed bands apply to each unit's product price, not to the
    // combined quantity. Two GHS 100 units therefore each receive the 10% band.
    const commission = calculateProgressiveCommission(v.price);
    const platformFee = money(commission.platformFee * quantity);
    const sellerAmount = money(commission.sellerAmount * quantity);
    const commissionBreakdown = commission.breakdown.map((band) => ({
      ...band,
      amountGhs: money(band.amountGhs * quantity),
      commissionGhs: money(band.commissionGhs * quantity),
    }));
    groups.get(sid).items.push({
      product: p._id,
      variant: v._id,
      title: p.title,
      image: v.imageUrl || p.imgUrl || "",
      color: v.color || "",
      size: v.size || "",
      attributes: v.attributes instanceof Map ? Object.fromEntries(v.attributes) : (v.attributes && typeof v.attributes === "object" ? { ...v.attributes } : {}),
      unitPrice: v.price,
      quantity,
      lineTotal,
      platformFee,
      commissionBeforePromo: platformFee,
      sellerAmount,
      commissionRateBps: commission.effectiveRateBps,
      commissionPolicyVersion: commission.policyVersion,
      commissionBreakdown,
    });
  }

  const groupList = [...groups.values()];
  const promoReservations = [];

  // Reserve a seller's promotional order slot atomically before calculating the
  // final payable split. The reservation remains attached to this order until
  // delivery is accepted or the seller order is cancelled.
  try {
    for (const group of groupList) {
      const reservation = await reserveSellerLaunchOrder(group.sellerId, orderId);
      if (!reservation) continue;
      const { discount } = applyLaunchPromoToItems(group.items);
      if (discount <= 0) {
        await releaseSellerLaunchOrder(group.sellerId, orderId);
        continue;
      }
      group.launchPromoApplied = true;
      group.launchPromoDiscount = discount;
      promoReservations.push({ sellerId: group.sellerId, orderId });
    }
  } catch (error) {
    for (const reservation of promoReservations) {
      await quiet(releaseSellerLaunchOrder(reservation.sellerId, reservation.orderId));
    }
    throw error;
  }

  const itemsTotal = money(groupList.reduce((sum, group) => sum + group.items.reduce((inner, item) => inner + item.lineTotal, 0), 0));
  const platformFeeTotal = money(groupList.reduce((sum, group) => sum + group.items.reduce((inner, item) => inner + Number(item.platformFee || 0), 0), 0));
  const deliveryFee = 0; // no delivery pricing yet; checkout says "confirmed on order"
  const grandTotal = money(itemsTotal + deliveryFee);
  const buyerCharge = calculateBuyerProcessingFee(grandTotal);

  // 5. Reserve stock atomically, line by line
  const reserved = [];
  const release = async () => {
    for (const r of reserved) {
      await quiet(
        Product.updateOne(
          { _id: r.product, "variants._id": r.variant },
          { $inc: { "variants.$.stock": r.quantity } }
        )
      );
    }
    for (const reservation of promoReservations) {
      await quiet(releaseSellerLaunchOrder(reservation.sellerId, reservation.orderId));
    }
  };
  let orderCreated = false;
  let paymentInitializationAttempted = false;

  try {
    for (const g of groupList) {
      for (const it of g.items) {
        const r = await Product.updateOne(
          { _id: it.product, variants: { $elemMatch: { _id: it.variant, stock: { $gte: it.quantity } } } },
          { $inc: { "variants.$.stock": -it.quantity } }
        );
        if (r.matchedCount === 0) {
          throw new HttpError(409, `${it.title} just sold out or has less stock than you asked for. Please review your cart.`);
        }
        reserved.push({ product: it.product, variant: it.variant, quantity: it.quantity });
      }
    }

    // Persist the pending order before calling Paystack. Payment initialization can be retried safely.
    const payment = {
      provider: "paystack",
      method: input.payment.method,
      status: "pending",
      reference: createReference(orderId),
      commissionBps: itemsTotal > 0 ? Math.round((platformFeeTotal / itemsTotal) * 10000) : 0,
      commissionPolicyVersion: COMMISSION_POLICY_VERSION,
      authorizationUrl: "",
      accessCode: "",
      amount: buyerCharge.totalAmount,
      baseAmount: grandTotal,
      processingFee: buyerCharge.processingFee,
      processingFeeRateBps: buyerCharge.rateBps,
      currency: "GHS",
      initializationStatus: "initializing",
      initializationStartedAt: new Date(),
    };

    // 6. Create the order and one sub-order per seller
    const now = new Date();
    const subDocs = groupList.map((g) => ({
      _id: g.id,
      order: orderId,
      buyer: buyerId,
      seller: g.sellerId,
      store: g.store,
      items: g.items,
      subtotal: money(g.items.reduce((t, i) => t + i.lineTotal, 0)),
      platformFee: money(g.items.reduce((t, i) => t + Number(i.platformFee || 0), 0)),
      commissionBeforePromo: money(g.items.reduce((t, i) => t + Number(i.commissionBeforePromo || 0), 0)),
      sellerAmount: money(g.items.reduce((t, i) => t + Number(i.sellerAmount || 0), 0)),
      launchPromoApplied: !!g.launchPromoApplied,
      launchPromoDiscount: money(g.launchPromoDiscount || 0),
      launchPromoPolicyVersion: g.launchPromoApplied ? CAMPAIGN_KEY : "",
      status: "placed",
      timeline: [{ status: "placed", at: now, note: "", by: buyerId }],
    }));

    let order = null;
    for (let attempt = 0; attempt < 4 && !order; attempt++) {
      try {
        order = await ShopOrder.create({
          _id: orderId,
          orderNumber: makeOrderNumber(),
          buyer: buyerId,
          idempotencyKey: input.key,
          address: input.address,
          phone: input.phone,
          subOrders: subDocs.map((s) => s._id),
          itemsTotal,
          deliveryFee,
          grandTotal,
          payment,
        });
      } catch (err) {
        if (err?.code === 11000 && err.keyPattern?.orderNumber) continue; // number clash: try again
        throw err;
      }
    }
    if (!order) throw new HttpError(500, "We couldn't create your order. Please try again.");
    orderCreated = true;

    const inserted = await SubOrder.insertMany(subDocs);
    const subs = inserted.map((d) => d.toObject());
    const orderObj = order.toObject();

    // Payment initialization happens only after the order and its seller sub-orders are durable.
    try {
      const buyer = await User.findById(buyerId).select("email").lean();
      if (!buyer?.email) throw new Error("Your account needs a valid email before checkout.");
      const frontendUrl = (process.env.CLIENT_URL || process.env.CLIENT_ORIGIN || "http://localhost:5173").split(",")[0].replace(/\/+$/, "");
      paymentInitializationAttempted = true;
      const checkout = await startPayment({
        reference: orderObj.payment.reference,
        amount: payment.amount,
        email: buyer.email,
        callbackUrl: `${frontendUrl}/orders/${orderId}/confirmation`,
        method: input.payment.method,
      });
      await ShopOrder.updateOne(
        { _id: orderId, "payment.status": "pending" },
        { $set: {
          "payment.authorizationUrl": checkout.authorizationUrl,
          "payment.accessCode": checkout.accessCode,
          "payment.initializationStatus": "initialized",
          "payment.initializationStartedAt": null,
        } }
      );
      orderObj.payment.authorizationUrl = checkout.authorizationUrl;
      orderObj.payment.accessCode = checkout.accessCode;
      orderObj.payment.initializationStatus = "initialized";
    } catch (paymentError) {
      console.error("Paystack initialization failed for order", String(orderId), paymentError.message);
      await ShopOrder.updateOne(
        { _id: orderId, "payment.status": "pending" },
        { $set: { "payment.initializationStatus": "failed", "payment.initializationStartedAt": null } }
      );
      orderObj.payment.initializationStatus = "failed";
    }

    // Keep cart lines until Paystack confirms payment. The payment reconciler
    // removes only the purchased quantities and preserves subsequent cart edits.

    // Stock notifications may be sent when the reservation is made.
    // Order notifications are sent only after Paystack verifies payment.
    await notifyLowStock(reserved);
    await logAudit(req, { action: "buyer_order_created", targetType: "order", targetId: orderObj._id, targetLabel: orderObj.orderNumber, meta: { paymentStatus: orderObj.payment?.status || "pending", sellerCount: subs.length, itemCount: subs.reduce((n, sub) => n + (sub.items || []).length, 0) } });

    return res.status(201).json({
      order: shapeOrder(orderObj, subs),
      authorizationUrl: orderObj.payment?.authorizationUrl || "",
      paymentStatus: orderObj.payment?.status || "pending",
      paymentInitializationStatus: orderObj.payment?.initializationStatus || "failed",
    });
  } catch (err) {
    // If persistence failed before contacting Paystack, remove incomplete records
    // and restore the reservation. Once a request reached Paystack, preserve the
    // order because the remote result may be ambiguous and must be reconciled.
    if (orderCreated && !paymentInitializationAttempted) {
      await quiet(SubOrder.deleteMany({ order: orderId }));
      await quiet(ShopOrder.deleteOne({ _id: orderId, "payment.status": "pending" }));
      await release();
    } else if (!orderCreated) {
      await release();
    }
    // Two requests with the same key at once: the loser returns the winner's order
    if (err?.code === 11000 && err.keyPattern?.idempotencyKey) {
      const won = await ShopOrder.findOne({ buyer: buyerId, idempotencyKey: input.key }).lean();
      if (won) {
        const paymentStatus = String(won.payment?.status || "pending");
        if (!["pending", "paid"].includes(paymentStatus)) {
          throw new HttpError(409, "This checkout has already ended. Return to your cart and start a new order.");
        }
        const persistedSubOrders = await SubOrder.countDocuments({ order: won._id });
        if (persistedSubOrders < (won.subOrders || []).length) {
          throw new HttpError(409, "Your order is still being prepared. Wait a moment and retry; do not submit another payment.");
        }
        return res.status(200).json({
          order: await fullOrder(won),
          authorizationUrl: paymentStatus === "pending" ? won.payment?.authorizationUrl || "" : "",
          paymentStatus,
          paymentInitializationStatus: won.payment?.initializationStatus || "failed",
        });
      }
    }
    throw err;
  }
});

/* ---------- GET /api/orders/:id (owner only) ---------- */

exports.getOrder = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, "Order not found");
  const order = await ShopOrder.findOne({ _id: req.params.id, buyer: req.user.id }).lean();
  if (!order) throw new HttpError(404, "Order not found"); // same answer for someone else's order
  return res.status(200).json({ order: await fullOrder(order) });
});

/* ---------- GET /api/orders (my orders, newest first) ---------- */

exports.listMine = asyncHandler(async (req, res) => {
  const orders = await ShopOrder.find({ buyer: req.user.id })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  if (orders.length === 0) return res.status(200).json({ orders: [] });

  const subs = await attachDisputes(
  await SubOrder.find({ order: { $in: orders.map((o) => o._id) } }).sort({ createdAt: 1 }).lean()
 );

  const byOrder = new Map();
  for (const s of subs) {
    const k = String(s.order);
    if (!byOrder.has(k)) byOrder.set(k, []);
    byOrder.get(k).push(s);
  }

  return res.status(200).json({
    orders: orders.map((o) => shapeOrder(o, byOrder.get(String(o._id)) || [])),
  });
});

/* ---------- PATCH /api/orders/:id/cancel  { subOrderId, reasonCode, note? } ----------
   placed    -> cancels right away
   confirmed -> sends a cancellation request to the seller (auto-approved after 24 h)
   later     -> refused                                                                  */
exports.cancelSubOrder = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const subOrderId = req.body?.subOrderId;
  if (!mongoose.isValidObjectId(id) || typeof subOrderId !== "string" || !mongoose.isValidObjectId(subOrderId)) {
    throw new HttpError(400, "Invalid order");
  }
  // Old clients send only free text in `reason`; that counts as "Other".
  const { code, text: reason } = resolveReason(BUYER_REASONS, req.body?.reasonCode || "other", req.body?.note ?? req.body?.reason);

  const order = await ShopOrder.findOne({ _id: id, buyer: req.user.id }).lean();
  if (!order) throw new HttpError(404, "Order not found");
  if (order.payment?.status !== "paid") {
    throw new HttpError(409, "You can cancel this seller's order after payment has been confirmed.");
  }

  const current = await SubOrder.findOne({ _id: subOrderId, order: order._id, buyer: req.user.id })
    .select("status cancelRequest")
    .lean();
  if (!current) throw new HttpError(404, "Order not found");

  if (current.status === "placed") {
    const sub = await cancelSubOrderNow({
      filter: { _id: subOrderId, order: order._id, buyer: req.user.id, status: "placed" },
      role: "buyer",
      actorId: req.user.id,
      reason,
    });
    if (!sub) throw new HttpError(409, "The seller just confirmed this order. You can send a cancellation request instead.");

    await notifyCancelled({ order, sub, buyerId: req.user.id });
    await logAudit(req, { action: "buyer_order_cancelled", targetType: "sub_order", targetId: sub._id, targetLabel: order.orderNumber, reason, meta: { status: sub.status } });
    const fresh = await ShopOrder.findById(order._id).lean();
    return res.status(200).json({ order: await fullOrder(fresh), requested: false });
  }

  if (current.status === "confirmed") {
    if (current.cancelRequest?.status) {
      throw new HttpError(409, "You already sent a cancellation request for this order.");
    }
    const sub = await SubOrder.findOneAndUpdate(
      { _id: subOrderId, order: order._id, buyer: req.user.id, status: "confirmed", "cancelRequest.status": { $exists: false } },
      { $set: { cancelRequest: { status: "pending", reasonCode: code, reason, requestedAt: new Date() } } },
      { returnDocument: "after" }
    ).lean();
    if (!sub) throw new HttpError(409, "This order just changed. Refresh and try again.");

    await notifyCancelRequest({ order, sub });
    await logAudit(req, { action: "buyer_order_cancel_requested", targetType: "sub_order", targetId: sub._id, targetLabel: order.orderNumber, reason, meta: { status: sub.status } });
    return res.status(200).json({ order: await fullOrder(order), requested: true });
  }

  throw new HttpError(409, "This order can no longer be cancelled because the seller has already packed or shipped it.");
});

/* ---------- "All good" and "Report a problem" ---------- */

const CONFIRM_WINDOW_DAYS = 7; // must match the frontend (utils/disputeLabels.js)
const REPORT_REASONS = ["wrong_item", "damaged", "not_received", "other"];
const PHOTO_REQUIRED = ["wrong_item", "damaged"]; // these need at least one photo as proof

function deliveredAt(sub) {
  if (sub.deliveredAt) return new Date(sub.deliveredAt);
  const entry = [...(sub.timeline || [])].reverse().find((t) => t.status === "delivered");
  return entry?.at ? new Date(entry.at) : null;
}

const inWindow = (sub) => {
  const at = deliveredAt(sub);
  return !!at && Date.now() - at.getTime() <= CONFIRM_WINDOW_DAYS * 24 * 60 * 60 * 1000;
};

// Loads the buyer's own delivered sub-order or throws a clear error
async function loadOwnSub(req) {
  const { id } = req.params;
  const subOrderId = req.body?.subOrderId;
  if (!mongoose.isValidObjectId(id) || typeof subOrderId !== "string" || !mongoose.isValidObjectId(subOrderId)) {
    throw new HttpError(400, "Invalid order");
  }
  const order = await ShopOrder.findOne({ _id: id, buyer: req.user.id }).lean();
  if (!order) throw new HttpError(404, "Order not found");
  const sub = await SubOrder.findOne({ _id: subOrderId, order: order._id, buyer: req.user.id }).lean();
  if (!sub) throw new HttpError(404, "Order not found");
  if (sub.status !== "delivered") {
    throw new HttpError(409, "You can do this after the seller marks the order as delivered.");
  }
  return { order, sub };
}

/* PATCH /api/orders/:id/confirm-received  { subOrderId } */
exports.confirmReceived = asyncHandler(async (req, res) => {
  const { order, sub } = await loadOwnSub(req);

  if (order.payment?.status !== "paid") {
    throw new HttpError(409, "Payment for this order has not been confirmed yet.");
  }
  if (sub.receivedAt) {
    if (sub.launchPromoApplied) {
      try {
        const { completeSellerLaunchOrder } = require("../services/sellerLaunchPromotion");
        await completeSellerLaunchOrder(sub.seller, order._id, sub.launchPromoDiscount);
      } catch (error) {
        console.error("founding seller promotion completion reconciliation failed:", error.message);
      }
    }
    return res.status(200).json({ ok: true, receivedAt: sub.receivedAt });
  }
  if (!inWindow(sub)) {
    throw new HttpError(409, `The ${CONFIRM_WINDOW_DAYS}-day window to confirm this order has passed.`);
  }
  if (await Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund", "resolving_split"] } })) {
    throw new HttpError(409, "You already reported a problem with this order.");
  }

  const hasDisputeRecord = await Dispute.exists({ subOrder: sub._id });
  if (sub.disputeLock) throw new HttpError(409, "A report or dispute decision is being processed for this seller order. Refresh and try again.");
  const now = new Date();
  // Receipt confirmation is scoped to this seller order, not sibling refunds.
  const activeRefundForThisSeller = (order.refunds || []).some((refund) =>
    ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) &&
    (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id))
  );
  if (sub.payoutStatus === "held" && !hasDisputeRecord) {
    throw new HttpError(409, "This seller balance is on hold while a refund or report is being processed. Refresh and try again shortly.");
  }
  const remainingSellerNet = Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0));
  const payoutCanBecomeEligible = order.payment?.status === "paid" && sub.status === "delivered" &&
    !activeRefundForThisSeller && !["processing", "needs_attention", "failed"].includes(sub.refundStatus) && remainingSellerNet > 0;
  const wasAlreadyHeld = sub.payoutStatus === "held";
  // A previously held allocation may be released after its dispute is resolved
  // and its refund is terminal. Do not release the temporary hold that exists
  // between a dispute's atomic payout lock and dispute-document insertion.
  const releaseResolvedDisputeHold = wasAlreadyHeld && !!hasDisputeRecord && payoutCanBecomeEligible;
  const updated = await SubOrder.findOneAndUpdate(
    {
      _id: sub._id, buyer: req.user.id, status: "delivered", receivedAt: null,
      disputeLock: { $ne: true },
      payoutStatus: wasAlreadyHeld && !releaseResolvedDisputeHold ? "held" : { $nin: ["held", "queued", "paid"] },
    },
    { $set: {
      receivedAt: now,
      receivedBy: "buyer",
      ...(!wasAlreadyHeld || releaseResolvedDisputeHold ? { payoutStatus: payoutCanBecomeEligible ? "eligible" : "held" } : {}),
    } },
    { returnDocument: "after" }
  ).lean();
  if (!updated && !sub.receivedAt) throw new HttpError(409, "This order changed. Refresh and try again.");
  const receivedSub = updated || sub;
  if (receivedSub.launchPromoApplied) {
    try {
      const { completeSellerLaunchOrder } = require("../services/sellerLaunchPromotion");
      await completeSellerLaunchOrder(receivedSub.seller, order._id, receivedSub.launchPromoDiscount);
    } catch (error) {
      console.error("founding seller promotion completion failed:", error.message);
    }
  }
  let payoutAction = null;
  try {
    const { executeSellerPayout } = require("../services/sellerPayoutTransferService");
    payoutAction = await executeSellerPayout({ orderId: order._id, subOrderId: sub._id });
  } catch (error) {
    console.error("seller payout could not be started after receipt confirmation:", error.message);
    payoutAction = { skipped: true, reason: "Payout needs admin review. The order receipt was saved." };
  }
  await logAudit(req, { action: "buyer_order_received", targetType: "sub_order", targetId: sub._id, targetLabel: order.orderNumber, meta: { payoutStatus: updated?.payoutStatus || sub.payoutStatus || "eligible" } });
  return res.status(200).json({
    ok: true,
    receivedAt: updated?.receivedAt || sub.receivedAt,
    payoutStatus: updated?.payoutStatus || sub.payoutStatus || "eligible",
    payoutAction,
  });
});

/* POST /api/orders/:id/report  (multipart: subOrderId, reason, message, images[0..3]) */
exports.reportProblem = asyncHandler(async (req, res) => {
  const reason = req.body?.reason;
  if (!REPORT_REASONS.includes(reason)) throw new HttpError(400, "Choose what went wrong");
  const message = text(req.body?.message, 10, 500, "Message");
  if (PHOTO_REQUIRED.includes(reason) && (req.files || []).length === 0) {
    throw new HttpError(400, "Please add at least one photo as proof.");
  }

  const { order, sub } = await loadOwnSub(req);

  if (sub.receivedAt) {
    throw new HttpError(409, "You already confirmed that you received this order.");
  }
  if (order.payment?.status !== "paid") {
    throw new HttpError(409, "A problem can only be reported on an order with confirmed payment.");
  }
  if (sub.refundStatus !== "none") {
    throw new HttpError(409, "A refund has already been started or recorded for this seller order. Contact support if you still need help.");
  }
  if (await Dispute.exists({ subOrder: sub._id })) {
    throw new HttpError(409, "A report already exists for this seller order. Refresh its status or contact support.");
  }
  if (!inWindow(sub)) {
    throw new HttpError(409, `The ${CONFIRM_WINDOW_DAYS}-day window to report a problem has passed.`);
  }

  // Every check passed: only now are evidence files sent to durable object storage.
  const images = await saveDisputePhotos(req);

  // Atomically reserve this seller allocation for dispute handling before
  // inserting the dispute. Payout initiation/retry also claims this same
  // sub-order state, so one of the two operations wins rather than racing.
  const payoutHold = await SubOrder.findOneAndUpdate(
    {
      _id: sub._id,
      status: "delivered",
      receivedAt: null,
      payoutStatus: { $nin: ["queued", "paid"] },
      disputeLock: { $ne: true },
      refundStatus: "none",
      $or: [
        { payoutTransferStatus: "failed" },
        { payoutTransferStatus: { $in: ["not_started", null] }, payoutTransferReference: { $in: ["", null] } },
      ],
    },
    { $set: { payoutStatus: "held", disputeLock: true } },
    { returnDocument: "after" }
  ).lean();
  if (!payoutHold) {
    await deleteDisputePhotos(images);
    throw new HttpError(409, "A seller payout is already being processed. Contact LUMORA support immediately so the transfer can be checked before this report is submitted.");
  }

  let dispute;
  try {
    dispute = await Dispute.create({
      subOrder: sub._id,
      order: order._id,
      orderNumber: order.orderNumber,
      buyer: req.user.id,
      seller: sub.seller,
      store: { _id: sub.store?._id, name: sub.store?.name },
      reason,
      message,
      images,
    });
  } catch (err) {
    await deleteDisputePhotos(images); // no orphan files if the dispute was not saved
    if (err?.code === 11000) throw new HttpError(409, "You already reported a problem with this order.");
    if (!(await Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund", "resolving_split"] } }))) {
      await SubOrder.updateOne(
        { _id: sub._id, payoutStatus: "held", disputeLock: true, $or: [
          { payoutTransferStatus: "failed" },
          { payoutTransferStatus: { $in: ["not_started", null] }, payoutTransferReference: { $in: ["", null] } },
        ] },
        { $set: { payoutStatus: sub.payoutStatus || "not_ready", disputeLock: false } }
      );
    }
    throw err;
  }

  // Freeze any unpaid seller allocation as soon as a dispute is opened.
  // A dispute opened concurrently with automatic receipt acceptance must win.
  await SubOrder.updateOne(
    { _id: sub._id, payoutStatus: { $ne: "paid" } },
    { $set: { payoutStatus: "held", disputeLock: true } }
  );

  await ShopOrder.updateOne({ _id: order._id }, { $set: { orderStatus: "DISPUTED" } });
  await notifyDisputeOpened({ order, sellerId: sub.seller, subOrderId: sub._id });
  await logAudit(req, { action: "buyer_problem_reported", targetType: "dispute", targetId: dispute._id, targetLabel: order.orderNumber, reason, meta: { disputeStatus: dispute.status, evidenceCount: images.length } });

  return res.status(201).json({ dispute: { _id: dispute._id, status: dispute.status, reason: dispute.reason } });
});