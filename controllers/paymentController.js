const mongoose = require("mongoose");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const { verifyPayment, verifyWebhookSignature } = require("../services/paymentService");
const { HttpError, asyncHandler } = require("../utils/validate");

function amountInPesewas(value) {
  return Math.round(Number(value) * 100);
}

async function markPaid(reference, verified) {
  if (verified?.status !== "success" || verified?.currency !== "GHS") return null;
  const order = await ShopOrder.findOne({ "payment.reference": reference });
  if (!order) return null;

  if (Number(verified.amount) !== amountInPesewas(order.grandTotal)) return null;
  if (String(verified.reference) !== String(order.payment.reference)) return null;

  const updated = await ShopOrder.findOneAndUpdate(
    { _id: order._id, "payment.status": { $in: ["pending", "processing"] } },
    {
      $set: {
        "payment.status": "paid",
        "payment.paidAt": verified.paid_at ? new Date(verified.paid_at) : new Date(),
        "payment.gatewayTransactionId": String(verified.id || ""),
        "payment.channel": verified.channel || "",
        "payment.initializationStatus": "initialized",
      },
    },
    { new: true }
  );

  if (updated) {
    const commissionBps = Number(process.env.PLATFORM_COMMISSION_BPS || 0);
    const safeBps = Number.isInteger(commissionBps) && commissionBps >= 0 && commissionBps <= 5000 ? commissionBps : 0;
    const subs = await SubOrder.find({ order: order._id }).select("_id subtotal").lean();
    for (const sub of subs) {
      const platformFee = Math.round(Number(sub.subtotal) * safeBps) / 10000;
      const sellerAmount = Math.max(0, Math.round((Number(sub.subtotal) - platformFee) * 100) / 100);
      await SubOrder.updateOne(
        { _id: sub._id, order: order._id },
        { $set: { sellerAmount, platformFee, payoutStatus: "held" } }
      );
    }
  }
  return updated || order;
}

exports.verifyForBuyer = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const reference = typeof req.query.reference === "string" ? req.query.reference : "";
  if (!mongoose.isValidObjectId(id) || !reference) throw new HttpError(400, "Invalid payment verification request.");

  const order = await ShopOrder.findOne({ _id: id, buyer: req.user.id });
  if (!order) throw new HttpError(404, "Order not found.");
  if (order.payment?.reference !== reference) throw new HttpError(400, "Payment reference does not match this order.");
  if (order.payment?.status === "paid") return res.status(200).json({ ok: true, paymentStatus: "paid" });

  const verified = await verifyPayment(reference);
  const paid = await markPaid(reference, verified);
  if (!paid) {
    return res.status(409).json({ ok: false, paymentStatus: verified?.status || "pending", message: "Paystack has not confirmed this payment yet." });
  }
  return res.status(200).json({ ok: true, paymentStatus: "paid" });
});

exports.paystackWebhook = asyncHandler(async (req, res) => {
  const raw = req.body;
  if (!Buffer.isBuffer(raw) || !verifyWebhookSignature(raw, req.headers)) return res.sendStatus(401);

  let event;
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    return res.sendStatus(400);
  }

  // Acknowledge unrelated events. Paystack retries non-200 responses.
  if (event?.event !== "charge.success" || !event?.data?.reference) return res.sendStatus(200);

  // Verify against Paystack's API before changing order/payment state.
  const verified = await verifyPayment(String(event.data.reference));
  if (verified?.status === "success") await markPaid(String(event.data.reference), verified);
  return res.sendStatus(200);
});
