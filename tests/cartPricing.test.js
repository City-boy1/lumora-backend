const test = require("node:test");
const assert = require("node:assert/strict");
const { hasCartPriceChanged } = require("../utils/cartPricing");

test("does not flag an unchanged price or a missing legacy snapshot", () => {
  assert.equal(hasCartPriceChanged(25, 25), false);
  assert.equal(hasCartPriceChanged(25.004, 25), false);
  assert.equal(hasCartPriceChanged(undefined, 30), false);
});

test("flags price increases and decreases at currency precision", () => {
  assert.equal(hasCartPriceChanged(25, 25.01), true);
  assert.equal(hasCartPriceChanged(25, 24.99), true);
});

test("treats invalid price snapshots as requiring review", () => {
  assert.equal(hasCartPriceChanged("invalid", 25), true);
});
