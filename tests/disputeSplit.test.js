const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateDisputeRefund } = require("../services/disputeSplit");

test("splits a dispute equally", () => {
  assert.deepEqual(calculateDisputeRefund({ remainingAmount: 100, splitMode: "equal" }), { refundAmount: 50, sellerGrossRemainder: 50, splitMode: "equal", buyerSharePercent: 50 });
});
test("supports an explicit buyer/seller ratio", () => {
  assert.deepEqual(calculateDisputeRefund({ remainingAmount: 100, splitMode: "ratio", buyerSharePercent: 60 }), { refundAmount: 60, sellerGrossRemainder: 40, splitMode: "ratio", buyerSharePercent: 60 });
});
test("supports an exact refund amount", () => {
  assert.equal(calculateDisputeRefund({ remainingAmount: 99.99, splitMode: "amount", refundAmount: 25.55 }).sellerGrossRemainder, 74.44);
});
test("rejects invalid ratios and over-refunds", () => {
  assert.throws(() => calculateDisputeRefund({ remainingAmount: 100, splitMode: "ratio", buyerSharePercent: 100 }));
  assert.throws(() => calculateDisputeRefund({ remainingAmount: 100, splitMode: "amount", refundAmount: 100.01 }));
});
