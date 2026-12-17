const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateLaunchPromoDiscount, applyLaunchPromoToItems, CAMPAIGN_LIMIT, ORDERS_PER_SELLER, MAX_DISCOUNT_PER_ORDER } = require("../services/sellerLaunchPromotion");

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

test("allocates the waiver across item commission without changing the order total", () => {
  const items = [
    { platformFee: 10, sellerAmount: 90 },
    { platformFee: 72, sellerAmount: 928 },
  ];
  const result = applyLaunchPromoToItems(items);
  assert.deepEqual(result, { originalCommission: 82, discount: 42, netCommission: 40 });
  assert.deepEqual(items.map((item) => item.platformFee), [0, 40]);
  assert.deepEqual(items.map((item) => item.launchPromoDiscount), [10, 32]);
  assert.deepEqual(items.map((item) => item.commissionBeforePromo), [10, 72]);
  assert.equal(items.reduce((sum, item) => sum + item.platformFee + item.sellerAmount, 0), 1100);
});

test("waives no more than the commission actually charged", () => {
  const items = [{ platformFee: 3.25, sellerAmount: 96.75 }];
  const result = applyLaunchPromoToItems(items);
  assert.equal(result.discount, 3.25);
  assert.equal(items[0].platformFee, 0);
  assert.equal(items[0].sellerAmount, 100);
});

test("rejects malformed promotional item allocations", () => {
  assert.throws(() => applyLaunchPromoToItems([{ platformFee: -1, sellerAmount: 10 }]), /Invalid item commission/);
  assert.throws(() => applyLaunchPromoToItems([{ platformFee: 1, sellerAmount: -1 }]), /Invalid seller allocation/);
});
