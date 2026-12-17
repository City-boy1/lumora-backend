const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateBuyerProcessingFee, gatewayFeeFromPesewas } = require("../services/paystackFee");

test("grosses up Ghana Paystack fee so the net covers the original order", () => {
  const result = calculateBuyerProcessingFee(100);
  assert.deepEqual(result, { baseAmount: 100, processingFee: 1.99, totalAmount: 101.99, rateBps: 195 });
  assert.equal(result.totalAmount - Math.round(result.totalAmount * 0.0195 * 100) / 100, 100);
});

test("uses integer pesewa rounding for small values", () => {
  const result = calculateBuyerProcessingFee(1);
  assert.equal(result.totalAmount, 1.02);
  assert.equal(result.processingFee, 0.02);
});

test("rejects invalid values and handles zero", () => {
  assert.throws(() => calculateBuyerProcessingFee(-1));
  assert.throws(() => calculateBuyerProcessingFee("abc"));
  assert.equal(calculateBuyerProcessingFee(0).totalAmount, 0);
});


test("normalizes Paystack's actual gateway fee from pesewas", () => {
  assert.equal(gatewayFeeFromPesewas(199), 1.99);
  assert.equal(gatewayFeeFromPesewas(0), 0);
  for (const value of [null, undefined, "", -1, 1.5, "not-a-fee", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(gatewayFeeFromPesewas(value), null);
  }
});
