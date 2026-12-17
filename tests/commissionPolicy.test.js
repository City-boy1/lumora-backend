const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateProgressiveCommission, COMMISSION_POLICY_VERSION } = require("../services/commissionPolicy");

test("applies the agreed flat 15% marketplace commission", () => {
  assert.equal(calculateProgressiveCommission(100).platformFee, 15);
  assert.equal(calculateProgressiveCommission(500).platformFee, 75);
  assert.equal(calculateProgressiveCommission(1000).platformFee, 150);
  assert.equal(calculateProgressiveCommission(3000).platformFee, 450);
});

test("returns the seller's 85% net and a stable policy snapshot", () => {
  const result = calculateProgressiveCommission(500);
  assert.equal(result.sellerAmount, 425);
  assert.equal(result.effectiveRateBps, 1500);
  assert.equal(result.policyVersion, COMMISSION_POLICY_VERSION);
  assert.equal(result.platformFee + result.sellerAmount, result.amount);
});

test("rounds at pesewa precision and handles a zero value", () => {
  const tiny = calculateProgressiveCommission(0.01);
  assert.equal(tiny.platformFee + tiny.sellerAmount, 0.01);
  assert.equal(calculateProgressiveCommission(0).platformFee, 0);
});

test("rejects invalid commission inputs", () => {
  assert.throws(() => calculateProgressiveCommission(-1), /valid non-negative/);
  assert.throws(() => calculateProgressiveCommission(Number.NaN), /valid non-negative/);
});

test("commission is 15% of the full unit price regardless of quantity", () => {
  const oneUnit = calculateProgressiveCommission(100);
  const quantity = 2;
  assert.equal(oneUnit.platformFee * quantity, 30);
  assert.equal(oneUnit.sellerAmount * quantity, 170);
});
