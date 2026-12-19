const mongoose = require("mongoose");
const Product = require("../models/product");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");

// Cancellation and inventory restoration are one MongoDB transaction.
// If any product/variant cannot be restored, the entire cancellation rolls back.
// The transaction also prevents duplicate stock restoration when jobs/webhooks race.
async function cancelSubOrder({ filter, role, actorId, reason, sellerFault = false, extraSet = {} }) {
  const session = await mongoose.startSession();
  let cancelled = null;

  try {
    await session.withTransaction(async () => {
      const set = {
        status: "cancelled",
        cancelReason: reason,
        cancelledByRole: role,
        sellerFault,
        stockReleasedAt: new Date(),
        ...extraSet,
      };
      if (actorId) set.cancelledBy = actorId;

      const entry = { status: "cancelled", at: new Date(), note: reason };
      if (actorId) entry.by = actorId;

      const sub = await SubOrder.findOneAndUpdate(
        filter,
        { $set: set, $push: { timeline: entry } },
        { returnDocument: "after", session }
      ).lean();
      if (!sub) return;

      for (const item of sub.items || []) {
        if (!item.product || !item.variant || !Number.isSafeInteger(Number(item.quantity)) || Number(item.quantity) < 1) {
          throw new Error("Cannot safely restore stock: cancelled order contains an incomplete inventory reference.");
        }
        const restored = await Product.updateOne(
          { _id: item.product, "variants._id": item.variant },
          { $inc: { "variants.$.stock": Number(item.quantity) } },
          { session }
        );
        if (restored.matchedCount !== 1 || restored.modifiedCount !== 1) {
          throw new Error("Cannot safely restore stock for a cancelled order item. Inventory restoration was rolled back.");
        }
      }

      const all = await SubOrder.find({ order: sub.order }).select("status").session(session).lean();
      const order = await ShopOrder.findById(sub.order).select("payment.status").session(session).lean();

      if (order?.payment?.status === "pending" && all.every((row) => row.status === "cancelled")) {
        await ShopOrder.updateOne(
          { _id: sub.order, "payment.status": "pending" },
          { $set: { "payment.status": "cancelled", orderStatus: "CANCELLED" } },
          { session }
        );
      }

      cancelled = sub;
    });
  } finally {
    await session.endSession();
  }

  if (cancelled) {
    if (cancelled.launchPromoApplied) {
      try {
        const { releaseSellerLaunchOrder } = require("./sellerLaunchPromotion");
        await releaseSellerLaunchOrder(cancelled.seller, cancelled.order);
      } catch (error) {
        console.error("founding seller promotion reservation release failed:", error.message);
      }
    }
    try {
      const { refundCancelledSellerOrder } = require("./sellerOrderRefundService");
      await refundCancelledSellerOrder(cancelled._id, { actorId, actorRole: role, reason });
    } catch (error) {
      console.error("automatic cancellation refund failed:", error.message);
      await SubOrder.updateOne({ _id: cancelled._id, status: "cancelled" }, { $set: { refundStatus: "needs_attention" } });
    }
  }
  return cancelled;
}

module.exports = { cancelSubOrder };
