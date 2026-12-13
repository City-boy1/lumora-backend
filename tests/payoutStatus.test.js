const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveSellerPayoutStatus } = require("../services/payoutStatus");

test("fully refunded cancelled seller order closes payout instead of remaining held", () => {
  assert.equal(resolveSellerPayoutStatus({
    orderStatus: "cancelled", subtotal: 100, refundedSubtotal: 100,
    sellerAmount: 85, refundedSellerAmount: 85, refundStatus: "refunded",
    paymentPaid: true,
  }), "cancelled");
});

test("cancelled seller order remains held while refund is pending or failed", () => {
  for (const refundStatus of ["processing", "needs_attention", "failed"]) {
    assert.equal(resolveSellerPayoutStatus({
      orderStatus: "cancelled", subtotal: 100, refundedSubtotal: 0,
      refundStatus, activeRefund: refundStatus !== "failed", paymentPaid: true,
    }), "held");
  }
});

test("partial refund cannot close a cancelled seller payout", () => {
  assert.equal(resolveSellerPayoutStatus({
    orderStatus: "cancelled", subtotal: 100, refundedSubtotal: 50,
    refundStatus: "partially_refunded", paymentPaid: true,
  }), "held");
});

test("only delivered, receipt-confirmed, undisputed seller orders become eligible", () => {
  const base = { orderStatus: "delivered", subtotal: 100, sellerAmount: 85, paymentPaid: true, receivedAt: new Date() };
  assert.equal(resolveSellerPayoutStatus(base), "eligible");
  assert.equal(resolveSellerPayoutStatus({ ...base, disputeOpen: true }), "held");
  assert.equal(resolveSellerPayoutStatus({ ...base, receivedAt: null }), "not_ready");
});
