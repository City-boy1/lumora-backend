const test = require("node:test");
const assert = require("node:assert/strict");
const { buildRefundAllocation } = require("../services/refundAllocation");

const subs = [
  { _id: "sub-a", seller: "seller-a", store: { name: "Store A" }, subtotal: 60, sellerAmount: 51, platformFee: 9 },
  { _id: "sub-b", seller: "seller-b", store: { name: "Store B" }, subtotal: 40, sellerAmount: 34, platformFee: 6 },
];
const order = { itemsTotal: 100, deliveryFee: 0, refunds: [] };

test("allocates a multi-seller full product refund and reconciles the 85/15 split", () => {
  const result = buildRefundAllocation({ order, subs, amount: 100 });
  assert.equal(result.deliveryAmount, 0);
  assert.deepEqual(result.sellerAllocations.map((x) => x.amount), [60, 40]);
  assert.deepEqual(result.sellerAllocations.map((x) => x.sellerAmount), [51, 34]);
  assert.deepEqual(result.sellerAllocations.map((x) => x.platformFee), [9, 6]);
  assert.equal(result.sellerAllocations.reduce((n, x) => n + x.amount, 0), 100);
});

test("allocates partial refunds proportionally in pesewas", () => {
  const result = buildRefundAllocation({ order, subs, amount: 20 });
  assert.deepEqual(result.sellerAllocations.map((x) => x.amount), [12, 8]);
  assert.deepEqual(result.sellerAllocations.map((x) => x.sellerAmount), [10.2, 6.8]);
  assert.deepEqual(result.sellerAllocations.map((x) => x.platformFee), [1.8, 1.2]);
});

test("counts processed refunds but does not permanently consume failed or pending refunds", () => {
  const prior = {
    ...order,
    refunds: [
      { status: "processed", sellerAllocations: [{ amount: 10 }], deliveryAmount: 2 },
      { status: "failed", sellerAllocations: [{ amount: 20 }], deliveryAmount: 0 },
      { status: "pending", sellerAllocations: [{ amount: 15 }], deliveryAmount: 0 },
    ],
  };
  const result = buildRefundAllocation({ order: prior, subs, amount: 88 });
  assert.equal(result.sellerAllocations.reduce((n, x) => n + x.amount, 0) + result.deliveryAmount, 88);
  assert.equal(result.sellerAllocations.reduce((n, x) => n + x.amount, 0), 88);
});

test("uses delivery balance only after remaining product value is exhausted", () => {
  const deliveryOrder = { itemsTotal: 100, deliveryFee: 5, refunds: [
    { status: "processed", sellerAllocations: [{ amount: 100 }], deliveryAmount: 0 },
  ] };
  const result = buildRefundAllocation({ order: deliveryOrder, subs, amount: 5 });
  assert.deepEqual(result.sellerAllocations, []);
  assert.equal(result.deliveryAmount, 5);
});

test("rejects refunds beyond remaining product and delivery value", () => {
  assert.throws(() => buildRefundAllocation({ order, subs, amount: 100.01 }), /exceeds the remaining/);
});

test("rejects zero and negative refunds", () => {
  assert.throws(() => buildRefundAllocation({ order, subs, amount: 0 }), /must be positive/);
  assert.throws(() => buildRefundAllocation({ order, subs, amount: -1 }), /must be positive/);
});
