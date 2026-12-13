const Notification = require("../models/notification");
const User = require("../models/user");
const UserSettings = require("../models/settings");
const { sendMail } = require("./mailer");

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (value) => `GHS ${Number(value || 0).toFixed(2)}`;

async function notifyFinance({ subOrderId, stage, reason = "" }) {
  try {
    const SubOrder = require("../models/subOrder");
    const ShopOrder = require("../models/shopOrder");
    const sub = await SubOrder.findById(subOrderId).lean();
    if (!sub) return;
    const [order, seller, buyer] = await Promise.all([
      ShopOrder.findById(sub.order).select("orderNumber payment.status").lean(),
      User.findById(sub.seller).select("name email").lean(),
      User.findById(sub.buyer).select("name email").lean(),
    ]);
    if (!order) return;

    const messages = {
      payment_confirmed: {
        sellerTitle: "Payment confirmed — order ready",
        sellerMessage: `Payment for order ${order.orderNumber} is confirmed. You can now process the items in this seller order.`,
        buyerTitle: "Payment confirmed",
        buyerMessage: `Your payment for order ${order.orderNumber} is confirmed. You can track each seller's progress in My orders.`,
        subject: `Payment confirmed · order ${order.orderNumber}`,
        sellerText: `Payment for order ${order.orderNumber} is confirmed. Please open your LUMORA sales dashboard to process the order.`,
        buyerText: `Your payment for order ${order.orderNumber} is confirmed. Track delivery in your LUMORA account.`,
      },
      payout_manual_success: {
        sellerTitle: "Your payout has been recorded",
        sellerMessage: `LUMORA has recorded your payout of ${money(Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)))} for order ${order.orderNumber} as paid.`,
        buyerTitle: "Seller payout recorded",
        buyerMessage: `The seller payout for order ${order.orderNumber} has been recorded as paid.`,
        subject: `LUMORA seller payout · order ${order.orderNumber}`,
        sellerText: `LUMORA has recorded your payout of ${money(Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)))} for order ${order.orderNumber} as paid. Contact support if the funds do not arrive.`,
        buyerText: `The seller payout for order ${order.orderNumber} has been recorded as paid.`,
      },
      payout_processing: {
        sellerTitle: "Seller payout processing",
        sellerMessage: `Your settlement of ${money(sub.sellerAmount)} for order ${order.orderNumber} has been submitted to Paystack. It is not marked paid until Paystack confirms success.`,
        buyerTitle: "Seller settlement update",
        buyerMessage: `The seller settlement for order ${order.orderNumber} is being processed after receipt confirmation.`,
        subject: `Seller payout processing · order ${order.orderNumber}`,
        sellerText: `Your settlement of ${money(sub.sellerAmount)} for order ${order.orderNumber} has been submitted to Paystack. Status: processing. LUMORA will update you after provider confirmation.`,
        buyerText: `The seller settlement for order ${order.orderNumber} is being processed after receipt confirmation.`,
      },
      payout_test_success: {
        sellerTitle: "Test payout completed",
        sellerMessage: `Paystack confirmed the test transfer of ${money(sub.sellerAmount)} for order ${order.orderNumber}. This is a simulation; no real money was transferred.`,
        buyerTitle: "Test seller settlement completed",
        buyerMessage: `The test transfer for the seller on order ${order.orderNumber} was confirmed. No real money was transferred.`,
        subject: `Test payout completed · order ${order.orderNumber}`,
        sellerText: `Paystack confirmed the test transfer of ${money(sub.sellerAmount)} for order ${order.orderNumber}. This is a simulation; no real money was transferred.`,
        buyerText: `The test transfer for the seller on order ${order.orderNumber} was confirmed. No real money was transferred.`,
      },
      payout_success: {
        sellerTitle: "Seller payout completed",
        sellerMessage: `Paystack confirmed your settlement of ${money(sub.sellerAmount)} for order ${order.orderNumber}.`,
        buyerTitle: "Seller settlement completed",
        buyerMessage: `The seller settlement for order ${order.orderNumber} has been confirmed by Paystack.`,
        subject: `Seller payout completed · order ${order.orderNumber}`,
        sellerText: `Paystack confirmed your settlement of ${money(sub.sellerAmount)} for order ${order.orderNumber}. Reference: ${sub.payoutTransferReference || "—"}.`,
        buyerText: `Paystack confirmed the seller settlement for order ${order.orderNumber}.`,
      },
      payout_failed: {
        sellerTitle: "Seller payout needs attention",
        sellerMessage: `Paystack did not complete the settlement for order ${order.orderNumber}. LUMORA will review the transfer before any retry.`,
        buyerTitle: "Seller settlement update",
        buyerMessage: `The seller settlement for order ${order.orderNumber} needs review. Your payment and delivery records remain available.`,
        subject: `Seller payout needs attention · order ${order.orderNumber}`,
        sellerText: `Paystack did not complete the settlement for order ${order.orderNumber}. LUMORA will review the provider status before any retry. ${reason}`,
        buyerText: `The seller settlement for order ${order.orderNumber} needs review. Your order remains recorded in LUMORA.`,
      },
    };
    const copy = messages[stage];
    if (!copy) return;
    const docs = [];
    const [sellerSettings, buyerSettings] = await Promise.all([
      UserSettings.findOne({ user: sub.seller }).select("notifications").lean(),
      UserSettings.findOne({ user: sub.buyer }).select("notifications").lean(),
    ]);
    if (seller && sellerSettings?.notifications?.orderNotifications !== false) {
      docs.push({ recipient: sub.seller, type: "order_update", title: copy.sellerTitle, message: copy.sellerMessage, link: `/dashboard/sales?sub=${sub._id}`, relatedOrder: order._id });
    }
    if (buyer && buyerSettings?.notifications?.orderUpdates !== false) {
      docs.push({ recipient: sub.buyer, type: "order_update", title: copy.buyerTitle, message: copy.buyerMessage, link: `/dashboard/orders?order=${order._id}`, relatedOrder: order._id });
    }
    if (docs.length) await Notification.insertMany(docs, { ordered: false });
    const isTestMode = process.env.PAYSTACK_AUTOMATED_PAYOUTS_MODE === "test" || (!process.env.PAYSTACK_AUTOMATED_PAYOUTS_MODE && String(process.env.PAYSTACK_SECRET_KEY || "").startsWith("sk_test_"));
    const mode = isTestMode ? "TEST MODE · NO REAL MONEY" : "LUMORA";
    if (seller?.email) await sendMail({
      to: seller.email, subject: copy.subject,
      text: `Hi ${seller.name || "Seller"},\n\n${copy.sellerText}\n\n${mode} · LUMORA`,
      html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:28px;color:#20202a"><div style="font-size:12px;letter-spacing:2px;color:#7567d8;font-weight:700">LUMORA · ${mode}</div><h2 style="margin:18px 0 10px">${esc(copy.sellerTitle)}</h2><p>Hi ${esc(seller.name || "Seller")},</p><p>${esc(copy.sellerMessage)}</p><p style="margin-top:24px;color:#777;font-size:12px">This is an automated account update. Do not share your payment or account credentials.</p></div>`,
    });
    if (buyer?.email) await sendMail({
      to: buyer.email, subject: copy.subject,
      text: `Hi ${buyer.name || "there"},\n\n${copy.buyerText}\n\n${mode} · LUMORA`,
      html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:28px;color:#20202a"><div style="font-size:12px;letter-spacing:2px;color:#7567d8;font-weight:700">LUMORA · ${mode}</div><h2 style="margin:18px 0 10px">${esc(copy.buyerTitle)}</h2><p>Hi ${esc(buyer.name || "there")},</p><p>${esc(copy.buyerMessage)}</p><p style="margin-top:24px;color:#777;font-size:12px">This is an automated account update from LUMORA.</p></div>`,
    });
  } catch (error) {
    console.error("notifyFinance:", error.message);
  }
}

module.exports = { notifyFinance };
