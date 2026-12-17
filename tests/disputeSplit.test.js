const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateDisputeRefund } = require("../services/disputeSplit");

test("splits a dispute equally", () => {
  assert.deepEqual(calculateDisputeRefund({ remainingAmount: 100, splitMode: "equal" }), { refundAmount: 50, buyerShareAmount: 50, sellerShareAmount: 50, sellerGrossRemainder: 50, platformCommission: 7.5, sellerNetPayout: 42.5, splitMode: "equal", buyerSharePercent: 50 });
});
test("supports an explicit buyer/seller ratio", () => {
  assert.deepEqual(calculateDisputeRefund({ remainingAmount: 100, splitMode: "ratio", buyerSharePercent: 60 }), { refundAmount: 60, buyerShareAmount: 60, sellerShareAmount: 40, sellerGrossRemainder: 40, platformCommission: 6, sellerNetPayout: 34, splitMode: "ratio", buyerSharePercent: 60 });
});
test("supports an exact refund amount", () => {
  assert.equal(calculateDisputeRefund({ remainingAmount: 99.99, splitMode: "amount", refundAmount: 25.55 }).sellerGrossRemainder, 74.44);
});
test("rejects invalid ratios and over-refunds", () => {
  assert.throws(() => calculateDisputeRefund({ remainingAmount: 100, splitMode: "ratio", buyerSharePercent: 100 }));
  assert.throws(() => calculateDisputeRefund({ remainingAmount: 100, splitMode: "amount", refundAmount: 100.01 }));
});


test("calculates the 15 percent platform commission from the seller's dispute share", () => {
  const result = calculateDisputeRefund({ remainingAmount: 100, splitMode: "amount", refundAmount: 60, commissionBps: 1500 });
  assert.equal(result.buyerShareAmount, 60);
  assert.equal(result.sellerShareAmount, 40);
  assert.equal(result.platformCommission, 6);
  assert.equal(result.sellerNetPayout, 34);
  assert.equal(result.buyerShareAmount + result.platformCommission + result.sellerNetPayout, 100);
});


test("uses the saved progressive commission snapshot for a dispute split", () => {
  const result = calculateDisputeRefund({
    remainingAmount: 100,
    splitMode: "amount",
    refundAmount: 60,
    platformFeeRemaining: 8,
  });
  assert.equal(result.buyerShareAmount, 60);
  assert.equal(result.sellerShareAmount, 40);
  assert.equal(result.platformCommission, 3.2);
  assert.equal(result.sellerNetPayout, 36.8);
  assert.equal(result.buyerShareAmount + result.platformCommission + result.sellerNetPayout, 100);
});
