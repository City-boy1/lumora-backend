const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateProgressiveCommission, COMMISSION_POLICY_VERSION } = require("../services/commissionPolicy");

test("applies the progressive marginal rates to the agreed examples", () => {
  assert.equal(calculateProgressiveCommission(100).platformFee, 10);
  assert.equal(calculateProgressiveCommission(500).platformFee, 42);
  assert.equal(calculateProgressiveCommission(1000).platformFee, 72);
  assert.equal(calculateProgressiveCommission(3000).platformFee, 182);
});

test("returns seller net and a stable policy snapshot", () => {
  const result = calculateProgressiveCommission(500);
  assert.equal(result.sellerAmount, 458);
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
