const crypto = require("crypto");
const mongoose = require("mongoose");
const User = require("../models/user");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
const Dispute = require("../models/dispute");
const Notification = require("../models/notification");
const ShoppingCart = require("../models/cart");
const UserSettings = require("../models/settings");
const ShopOrder = require("../models/shopOrder");
const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const DeletionRequest = require("../models/deletionRequest");
const { hashPassword } = require("../utils/password");
const { deleteAvatarFile } = require("../middleware/uploadAvatar");

const OPEN_STATUSES = ["placed", "confirmed", "packed", "shipped"];

// What stops an account from being closed right now.
async function countBlockers(userId) {
  const pendingRefundStatuses = ["pending", "processing", "needs_attention", "failed", "pending_review"];
  const [openOrders, openDisputes, awaitingReceipt, unsettledPayouts, sellerRefunds, buyerRefunds] = await Promise.all([
    SubOrder.countDocuments({ $or: [{ buyer: userId }, { seller: userId }], status: { $in: OPEN_STATUSES } }),
    Dispute.countDocuments({
      $or: [{ buyer: userId }, { seller: userId }],
      status: { $in: ["open", "resolving_refund", "resolving_split"] },
    }),
    // A delivered buyer order is still active until receipt is confirmed or a dispute is resolved.
    SubOrder.countDocuments({ buyer: userId, status: "delivered", receivedAt: null }),
    // Sellers must receive every non-cancelled balance before closing their account.
    SubOrder.countDocuments({
      seller: userId,
      status: { $ne: "cancelled" },
      payoutStatus: { $nin: ["paid", "test_completed", "cancelled"] },
    }),
    SubOrder.countDocuments({ seller: userId, refundStatus: { $in: ["processing", "needs_attention", "failed"] } }),
    ShopOrder.countDocuments({
      buyer: userId,
      refunds: { $elemMatch: { status: { $in: pendingRefundStatuses } } },
    }),
  ]);
  return {
    openOrders,
    openDisputes,
    awaitingReceipt,
    unsettledPayouts,
    pendingRefunds: sellerRefunds + buyerRefunds,
  };
}

// Anonymises the account. Orders, disputes and reviews stay (records, refunds), but no longer
// point to a real person. `user` must be a lean document loaded BEFORE this runs (for the avatar path).
async function closeAccount(user) {
  const id = user._id;
  const password = await hashPassword(crypto.randomBytes(32).toString("hex"));
  const session = await mongoose.startSession();

  try {
    // Account anonymisation, store suspension and payout-detail deletion are
    // one atomic operation. A failed closure must not leave a live store or
    // retained bank/MoMo details behind.
    await session.withTransaction(async () => {
      await SellerPayoutDestination.deleteOne({ seller: id }, { session });
      await DeletionRequest.updateMany(
        { user: id },
        { $set: { userName: "Deleted user", userEmail: "", reason: "" } },
        { session }
      );
      await Store.updateOne(
        { owner: id, status: "active" },
        { $set: { status: "suspended", suspendedAt: new Date(), suspensionReason: "Account closed" } },
        { session }
      );
      await User.updateOne(
        { _id: id },
        {
          $set: {
            name: "Deleted user",
            email: `deleted-${id}@deleted.invalid`,
            password,
            avatar: "",
            phone: "",
            bio: "",
            address: { addressLine: "", apartment: "", city: "", region: "" },
            deliveryInstructions: "",
            deletedAt: new Date(),
            refreshTokenHash: null,
            refreshTokenPrevHash: null,
            refreshTokenPrevUntil: null,
            passwordResetHash: null,
            passwordResetExpires: null,
          },
        },
        { session }
      );
    });
  } finally {
    await session.endSession();
  }

  // Non-financial cleanup must not undo a completed closure.
  const cleanup = await Promise.allSettled([
    ShoppingCart.deleteOne({ user: id }),
    Notification.deleteMany({ recipient: id }),
    UserSettings.deleteOne({ user: id }),
    deleteAvatarFile(user.avatar),
  ]);
  for (const result of cleanup) {
    if (result.status === "rejected") console.error("account closure cleanup failed:", result.reason?.message || result.reason);
  }
}

module.exports = { countBlockers, closeAccount, OPEN_STATUSES };