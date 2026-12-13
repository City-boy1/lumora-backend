[stdout cut: the last 4000 of 14638 bytes]
tMinor > 0) {
      matchedOrder = await ShopOrder.findOne({ "payment.reference": transactionReference });
      const candidates = matchedOrder?.refunds?.filter((item) =>
        Math.round(Number(item.amount) * 100) === amountMinor
      ) || [];
      if (candidates.length === 1) refundReference = candidates[0].reference;
    }

    // Do not apply an event for the wrong currency or a different payment.
    if (!refundReference || (currency && currency !== "GHS")) return res.sendStatus(500);
    const adminPayments = require("./adminPaymentsController");
    await adminPayments.applyRefundEvent(refundReference, refundEvents[event.event], event.data);
    return res.sendStatus(200);
  }

  // Acknowledge unrelated events. Paystack retries non-200 responses.
  if (event?.event !== "charge.success" || !event?.data?.reference) return res.sendStatus(200);

  // Verify against Paystack's API before changing order/payment state.
  const verified = await verifyPayment(String(event.data.reference));
  if (verified?.status === "success") await markPaid(String(event.data.reference), verified);
  return res.sendStatus(200);
});

// Paystack server-side transfer approval URL. It only approves a transfer that
// exactly matches a locked, admin-initiated LUMORA seller settlement.
exports.transferApproval = async (req, res) => {
  try {
    const body = req.body || {};
    const reference = String(body.reference || "");
    const amount = Number(body.amount);
    const currency = String(body.currency || "").toUpperCase();
    const source = String(body.source || "").toLowerCase();
    const recipientValue = body.recipient && typeof body.recipient === "object" ? body.recipient.id : body.recipient;
    if (!reference || !Number.isSafeInteger(amount) || amount < 1 || currency !== "GHS" || source !== "balance") return res.status(400).json({});

    const sub = await SubOrder.findOne({ payoutTransferReference: reference }).lean();
    if (!sub || sub.disputeLock || sub.refundStatus === "failed" || sub.status !== "delivered" || !sub.receivedAt || !["queued", "paid", "test_completed"].includes(sub.payoutStatus)) return res.status(400).json({});
    const [order, destination, dispute] = await Promise.all([
      ShopOrder.findById(sub.order).select("payment.status refunds").lean(),
      SellerPayoutDestination.findOne({ seller: sub.seller }).select("+paystackRecipientCode +paystackRecipientId").lean(),
      Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund"] } }),
    ]);
    if (!order || order.payment?.status !== "paid" || dispute || sub.refundStatus === "failed" || !destination || destination.status !== "confirmed" || !destination.sellerConfirmedAt) return res.status(400).json({});
    const activeRefund = (order.refunds || []).some((refund) => ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) && (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id)));
    if (activeRefund) return res.status(400).json({});
    const expectedAmount = Math.round(Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)) * 100);
    if (amount !== expectedAmount || expectedAmount <= 0) return res.status(400).json({});

    let recipientId = String(destination.paystackRecipientId || "");
    if (!recipientId) {
      const recipient = await fetchTransferRecipient(String(destination.paystackRecipientCode || ""));
      recipientId = recipient?.id != null ? String(recipient.id) : "";
      if (!recipientId) return res.status(400).json({});
      await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: { paystackRecipientId: recipientId } });
    }
    if (String(recipientValue || "") !== recipientId) return res.status(400).json({});
    return res.status(200).json({});
  } catch (error) {
    console.error("Paystack transfer approval validation failed:", error.message);
    return res.status(400).json({});
  }
};