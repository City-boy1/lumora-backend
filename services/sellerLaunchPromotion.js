const LaunchPromotionCampaign = require("../models/launchPromotionCampaign");
const SellerLaunchPromotion = require("../models/sellerLaunchPromotion");

const CAMPAIGN_KEY = "founding_seller_boost_2026_v1";
const CAMPAIGN_LIMIT = 50;
const ORDERS_PER_SELLER = 5;
const MAX_DISCOUNT_PER_ORDER = 42;

const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

function calculateLaunchPromoDiscount(platformCommission) {
  const cents = Math.round(Number(platformCommission) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error("Invalid commission amount for launch promotion.");
  return Math.min(cents, MAX_DISCOUNT_PER_ORDER * 100) / 100;
}

function applyLaunchPromoToItems(items) {
  if (!Array.isArray(items)) throw new Error("Promotion items must be an array.");
  let originalCommissionCents = 0;
  for (const item of items) {
    const feeCents = Math.round(Number(item.platformFee) * 100);
    if (!Number.isSafeInteger(feeCents) || feeCents < 0) throw new Error("Invalid item commission for launch promotion.");
    item.commissionBeforePromo = feeCents / 100;
    item.launchPromoDiscount = 0;
    originalCommissionCents += feeCents;
  }
  if (!Number.isSafeInteger(originalCommissionCents)) throw new Error("Promotion commission total is too large.");

  const discountCents = Math.min(originalCommissionCents, MAX_DISCOUNT_PER_ORDER * 100);
  let remainingDiscountCents = discountCents;
  for (const item of items) {
    const feeCents = Math.round(Number(item.platformFee) * 100);
    const itemDiscountCents = Math.min(feeCents, remainingDiscountCents);
    const sellerCents = Math.round(Number(item.sellerAmount) * 100);
    if (!Number.isSafeInteger(sellerCents) || sellerCents < 0) throw new Error("Invalid seller allocation for launch promotion.");
    item.commissionBeforePromo = feeCents / 100;
    item.platformFee = (feeCents - itemDiscountCents) / 100;
    item.sellerAmount = (sellerCents + itemDiscountCents) / 100;
    item.launchPromoDiscount = itemDiscountCents / 100;
    remainingDiscountCents -= itemDiscountCents;
    if (remainingDiscountCents === 0) break;
  }
  return {
    originalCommission: originalCommissionCents / 100,
    discount: discountCents / 100,
    netCommission: (originalCommissionCents - discountCents) / 100,
  };
}

async function enrollSeller(sellerId) {
  const existing = await SellerLaunchPromotion.findOne({ seller: sellerId }).lean();
  if (existing) return existing;

  try {
    await LaunchPromotionCampaign.updateOne(
      { _id: CAMPAIGN_KEY },
      { $setOnInsert: { slotsUsed: 0 } },
      { upsert: true }
    );
  } catch (error) {
    // Another first-time seller may have created the singleton campaign row.
    if (error?.code !== 11000) throw error;
  }
  const claim = await LaunchPromotionCampaign.findOneAndUpdate(
    { _id: CAMPAIGN_KEY, slotsUsed: { $lt: CAMPAIGN_LIMIT } },
    { $inc: { slotsUsed: 1 } },
    { new: true }
  ).lean();
  if (!claim) return null;

  try {
    return await SellerLaunchPromotion.create({
      seller: sellerId,
      campaignKey: CAMPAIGN_KEY,
      enrolledAt: new Date(),
      status: "active",
    });
  } catch (error) {
    // Compensate a failed/duplicate enrollment so a slot is never charged twice.
    await LaunchPromotionCampaign.updateOne(
      { _id: CAMPAIGN_KEY, slotsUsed: { $gt: 0 } },
      { $inc: { slotsUsed: -1 } }
    );
    if (error?.code === 11000) return SellerLaunchPromotion.findOne({ seller: sellerId }).lean();
    throw error;
  }
}

async function reserveSellerLaunchOrder(sellerId, orderId) {
  const prior = await SellerLaunchPromotion.findOne({
    seller: sellerId,
    $or: [{ reservedOrders: orderId }, { completedOrderIds: orderId }],
  }).lean();
  if (prior) return { promotion: prior, alreadyReserved: prior.reservedOrders.some((id) => String(id) === String(orderId)) };

  const promotion = await SellerLaunchPromotion.findOneAndUpdate(
    {
      seller: sellerId,
      status: "active",
      completedOrders: { $lt: ORDERS_PER_SELLER },
      reservedOrders: { $ne: orderId },
      $expr: {
        $lt: [
          { $add: ["$completedOrders", { $size: { $ifNull: ["$reservedOrders", []] } }] },
          ORDERS_PER_SELLER,
        ],
      },
    },
    { $addToSet: { reservedOrders: orderId } },
    { new: true }
  ).lean();

  return promotion ? { promotion, alreadyReserved: false } : null;
}

async function completeSellerLaunchOrder(sellerId, orderId, discountAmount = 0) {
  const discount = money(discountAmount);
  const updated = await SellerLaunchPromotion.findOneAndUpdate(
    {
      seller: sellerId,
      reservedOrders: orderId,
      completedOrderIds: { $ne: orderId },
      completedOrders: { $lt: ORDERS_PER_SELLER },
    },
    {
      $pull: { reservedOrders: orderId },
      $addToSet: { completedOrderIds: orderId },
      $inc: { completedOrders: 1, totalDiscount: discount },
    },
    { new: true }
  ).lean();

  if (updated && updated.completedOrders >= ORDERS_PER_SELLER) {
    await SellerLaunchPromotion.updateOne(
      { _id: updated._id, completedOrders: { $gte: ORDERS_PER_SELLER } },
      { $set: { status: "exhausted" } }
    );
  }
  return updated;
}

async function releaseSellerLaunchOrder(sellerId, orderId) {
  return SellerLaunchPromotion.updateOne(
    { seller: sellerId, reservedOrders: orderId },
    { $pull: { reservedOrders: orderId } }
  );
}

async function getSellerLaunchPromotion(sellerId) {
  const promotion = await SellerLaunchPromotion.findOne({ seller: sellerId })
    .select("campaignKey enrolledAt status completedOrders totalDiscount reservedOrders")
    .lean();
  if (!promotion) return null;
  return {
    campaignKey: promotion.campaignKey,
    enrolledAt: promotion.enrolledAt,
    status: promotion.status,
    completedOrders: promotion.completedOrders,
    ordersRemaining: Math.max(0, ORDERS_PER_SELLER - promotion.completedOrders - (promotion.reservedOrders || []).length),
    reservedOrders: (promotion.reservedOrders || []).length,
    totalDiscount: Number(promotion.totalDiscount || 0),
    maxDiscountPerOrder: MAX_DISCOUNT_PER_ORDER,
    maxOrders: ORDERS_PER_SELLER,
  };
}

module.exports = {
  CAMPAIGN_KEY,
  CAMPAIGN_LIMIT,
  ORDERS_PER_SELLER,
  MAX_DISCOUNT_PER_ORDER,
  calculateLaunchPromoDiscount,
  applyLaunchPromoToItems,
  enrollSeller,
  reserveSellerLaunchOrder,
  completeSellerLaunchOrder,
  releaseSellerLaunchOrder,
  getSellerLaunchPromotion,
};
