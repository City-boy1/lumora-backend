function resolveSellerPayoutStatus({
  orderStatus,
  subtotal = 0,
  refundedSubtotal = 0,
  sellerAmount = 0,
  refundedSellerAmount = 0,
  sellerFeeDeduction = 0,
  activeRefund = false,
  refundStatus = "none",
  disputeOpen = false,
  paymentPaid = false,
  receivedAt = null,
}) {
  const uncertainRefund = ["processing", "needs_attention", "failed"].includes(String(refundStatus || "none"));
  if (orderStatus === "cancelled") {
    const fullyRefunded = Number(refundedSubtotal || 0) >= Number(subtotal || 0) - 0.005;
    return fullyRefunded && !activeRefund && !uncertainRefund ? "cancelled" : "held";
  }
  const net = Math.max(0, Number(sellerAmount || 0) - Number(refundedSellerAmount || 0) - Number(sellerFeeDeduction || 0));
  const eligible = paymentPaid && orderStatus === "delivered" && !!receivedAt &&
    net > 0 && !activeRefund && !uncertainRefund && !disputeOpen;
  if (eligible) return "eligible";
  if (activeRefund || uncertainRefund || disputeOpen) return "held";
  return "not_ready";
}

module.exports = { resolveSellerPayoutStatus };
