const Notification = require("../models/notification");
const UserSettings = require("../models/settings");

async function allowed(userId, key) {
  try {
    const s = await UserSettings.findOne({ user: userId }).select("notifications").lean();
    return s?.notifications?.[key] !== false;
  } catch {
    return true;
  }
}

async function notifyOrderPlaced({ order, subOrders, buyerId }) {
  try {
    const docs = [];

    if (await allowed(buyerId, "orderUpdates")) {
      docs.push({
        recipient: buyerId,
        type: "order_update",
        title: "Order placed",
        message: `Your order ${order.orderNumber} was placed.`,
        link: `/orders/${order._id}/confirmation`,
        relatedOrder: order._id,
      });
    }

    for (const s of subOrders) {
      if (await allowed(s.seller, "orderNotifications")) {
        const count = s.items.reduce((n, i) => n + i.quantity, 0);
        docs.push({
          recipient: s.seller,
          type: "new_order",
          title: "New order",
          message: `New order ${order.orderNumber}: ${count} item${count === 1 ? "" : "s"}.`,
          link: `/dashboard/sales?sub=${s._id}`,
          relatedOrder: order._id,
        });
      }
    }

    if (docs.length) await Notification.insertMany(docs, { ordered: false });
  } catch (err) {
    console.error("notifyOrderPlaced:", err); // never undo an order for a notification
  }
}

async function notifyCancelled({ order, sub, buyerId }) {
  try {
    const docs = [];
    if (await allowed(sub.seller, "orderNotifications")) {
      docs.push({
        recipient: sub.seller,
        type: "order_update",
        title: "Order cancelled",
        message: `Order ${order.orderNumber} was cancelled by the buyer.`,
        link: `/dashboard/sales?sub=${sub._id}`,
        relatedOrder: order._id,
      });
    }
    if (await allowed(buyerId, "orderUpdates")) {
      docs.push({
        recipient: buyerId,
        type: "order_update",
        title: "Order cancelled",
        message: order.payment?.status === "paid"
          ? `Your order from ${sub.store?.name || "the seller"} (${order.orderNumber}) was cancelled. An automatic refund for this seller portion is being sent to your original payment method. Your other seller orders will continue normally. We will notify you when the refund is confirmed.`
          : `Your order from ${sub.store?.name || "the seller"} (${order.orderNumber}) was cancelled.`,
        link: `/dashboard/orders?order=${order._id}`,
        relatedOrder: order._id,
      });
    }
    if (docs.length) await Notification.insertMany(docs, { ordered: false });
  } catch (err) {
    console.error("notifyCancelled:", err);
  }
}


async function notifyReceiptAutoAccepted({ order, sub }) {
  try {
    const docs = [];
    if (await allowed(sub.buyer, "orderUpdates")) {
      docs.push({
        recipient: sub.buyer,
        type: "order_update",
        title: "Delivery automatically accepted",
        message: `The seven-day review period for order ${order.orderNumber} from ${sub.store?.name || "the seller"} ended without a report. Delivery was automatically accepted.`,
        link: `/dashboard/orders?order=${order._id}`,
        relatedOrder: order._id,
      });
    }
    if (await allowed(sub.seller, "orderNotifications")) {
      docs.push({
        recipient: sub.seller,
        type: "order_update",
        title: "Order receipt accepted",
        message: `The buyer's seven-day review period ended for order ${order.orderNumber}. Your seller allocation is now eligible for settlement review.`,
        link: `/dashboard/sales?sub=${sub._id}`,
        relatedOrder: order._id,
      });
    }
    if (docs.length) await Notification.insertMany(docs, { ordered: false });
  } catch (err) {
    console.error("notifyReceiptAutoAccepted:", err);
  }
}

module.exports = { notifyOrderPlaced, notifyCancelled, notifyReceiptAutoAccepted };