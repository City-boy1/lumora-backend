const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateLaunchPromoDiscount, CAMPAIGN_LIMIT, ORDERS_PER_SELLER, MAX_DISCOUNT_PER_ORDER } = require("../services/sellerLaunchPromotion");

test("founding seller offer is capped at 50 sellers and five completed orders", () => {
  assert.equal(CAMPAIGN_LIMIT, 50);
  assert.equal(ORDERS_PER_SELLER, 5);
});

test("launch discount waives no more than GHS 42 of commission per order", () => {
  assert.equal(calculateLaunchPromoDiscount(10), 10);
  assert.equal(calculateLaunchPromoDiscount(42), 42);
  assert.equal(calculateLaunchPromoDiscount(182), MAX_DISCOUNT_PER_ORDER);
  assert.equal(calculateLaunchPromoDiscount(0), 0);
});

test("launch discount rejects invalid commission values", () => {
  assert.throws(() => calculateLaunchPromoDiscount(-1), /Invalid commission/);
  assert.throws(() => calculateLaunchPromoDiscount(Number.NaN), /Invalid commission/);
});
