const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateDisputeRefund } = require("../services/disputeSplit");

test("splits a dispute equally using its saved progressive commission snapshot", () => {
  assert.deepEqual(calculateDisputeRefund({ remainingAmount: 100, splitMode: "equal", platformFeeRemaining: 10 }), { refundAmount: 50, buyerShareAmount: 50, sellerShareAmount: 50, sellerGrossRemainder: 50, platformCommission: 5, sellerNetPayout: 45, splitMode: "equal", buyerSharePercent: 50 });
});
test("supports an explicit buyer/seller ratio", () => {
  assert.deepEqual(calculateDisputeRefund({ remainingAmount: 100, splitMode: "ratio", buyerSharePercent: 60, platformFeeRemaining: 10 }), { refundAmount: 60, buyerShareAmount: 60, sellerShareAmount: 40, sellerGrossRemainder: 40, platformCommission: 4, sellerNetPayout: 36, splitMode: "ratio", buyerSharePercent: 60 });
});
test("supports an exact refund amount", () => {
  assert.equal(calculateDisputeRefund({ remainingAmount: 99.99, splitMode: "amount", refundAmount: 25.55 }).sellerGrossRemainder, 74.44);
});
test("rejects invalid ratios and over-refunds", () => {
  assert.throws(() => calculateDisputeRefund({ remainingAmount: 100, splitMode: "ratio", buyerSharePercent: 100 }));
  assert.throws(() => calculateDisputeRefund({ remainingAmount: 100, splitMode: "amount", refundAmount: 100.01 }));
});


test("uses only an explicitly supplied commission rate when no saved fee snapshot exists", () => {
  const result = calculateDisputeRefund({ remainingAmount: 100, splitMode: "amount", refundAmount: 60, commissionBps: 0 });
  assert.equal(result.buyerShareAmount, 60);
  assert.equal(result.sellerShareAmount, 40);
  assert.equal(result.platformCommission, 0);
  assert.equal(result.sellerNetPayout, 40);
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
