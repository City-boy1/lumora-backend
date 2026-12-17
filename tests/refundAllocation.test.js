const test = require("node:test");
const assert = require("node:assert/strict");
const { buildRefundAllocation } = require("../services/refundAllocation");

const subs = [
  { _id: "sub-a", seller: "seller-a", store: { name: "Store A" }, subtotal: 60, sellerAmount: 54, platformFee: 6 },
  { _id: "sub-b", seller: "seller-b", store: { name: "Store B" }, subtotal: 40, sellerAmount: 36, platformFee: 4 },
];
const order = { itemsTotal: 100, deliveryFee: 0, refunds: [] };

test("allocates a multi-seller full product refund and preserves the saved progressive commission allocation", () => {
  const result = buildRefundAllocation({ order, subs, amount: 100 });
  assert.equal(result.deliveryAmount, 0);
  assert.deepEqual(result.sellerAllocations.map((x) => x.amount), [60, 40]);
  assert.deepEqual(result.sellerAllocations.map((x) => x.sellerAmount), [54, 36]);
  assert.deepEqual(result.sellerAllocations.map((x) => x.platformFee), [6, 4]);
  assert.equal(result.sellerAllocations.reduce((n, x) => n + x.amount, 0), 100);
});

test("allocates partial refunds proportionally in pesewas", () => {
  const result = buildRefundAllocation({ order, subs, amount: 20 });
  assert.deepEqual(result.sellerAllocations.map((x) => x.amount), [12, 8]);
  assert.deepEqual(result.sellerAllocations.map((x) => x.sellerAmount), [10.8, 7.2]);
  assert.deepEqual(result.sellerAllocations.map((x) => x.platformFee), [1.2, 0.8]);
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

test("allocates one-pesewa rounding remainder deterministically across sellers", () => {
  const tinySubs = [
    { _id: "a", seller: "a", subtotal: 0.01, sellerAmount: 0.01, platformFee: 0 },
    { _id: "b", seller: "b", subtotal: 0.01, sellerAmount: 0.01, platformFee: 0 },
    { _id: "c", seller: "c", subtotal: 0.01, sellerAmount: 0.01, platformFee: 0 },
  ];
  const result = buildRefundAllocation({
    order: { itemsTotal: 0.03, deliveryFee: 0, refunds: [] },
    subs: tinySubs,
    amount: 0.02,
  });
  assert.equal(result.sellerAllocations.reduce((sum, item) => sum + Math.round(item.amount * 100), 0), 2);
  assert.deepEqual(result.sellerAllocations.map((item) => item.amount), [0.01, 0.01]);
});

test("uses each seller's remaining balance after an earlier processed partial refund", () => {
  const partiallyRefundedSubs = [
    { ...subs[0], refundedSubtotal: 30, refundedSellerAmount: 27, refundedPlatformFee: 3 },
    { ...subs[1], refundedSubtotal: 0, refundedSellerAmount: 0, refundedPlatformFee: 0 },
  ];
  const priorOrder = {
    itemsTotal: 100,
    deliveryFee: 0,
    refunds: [{ status: "processed", sellerAllocations: [{ amount: 30 }], deliveryAmount: 0 }],
  };
  const result = buildRefundAllocation({ order: priorOrder, subs: partiallyRefundedSubs, amount: 70 });
  assert.deepEqual(result.sellerAllocations.map((item) => item.amount), [30, 40]);
  assert.deepEqual(result.sellerAllocations.map((item) => item.sellerAmount), [27, 36]);
  assert.deepEqual(result.sellerAllocations.map((item) => item.platformFee), [3, 4]);
});

test("rejects refunds beyond remaining product and delivery value", () => {
  assert.throws(() => buildRefundAllocation({ order, subs, amount: 100.01 }), /exceeds the remaining/);
});

test("rejects zero and negative refunds", () => {
  assert.throws(() => buildRefundAllocation({ order, subs, amount: 0 }), /must be positive/);
  assert.throws(() => buildRefundAllocation({ order, subs, amount: -1 }), /must be positive/);
});

test("refunds only the selected cancelled seller even if a sibling was already refunded", () => {
  const priorOrder = {
    itemsTotal: 100,
    deliveryFee: 0,
    refunds: [{ status: "processed", sellerAllocations: [{ subOrder: "sub-a", amount: 60 }], deliveryAmount: 0 }],
  };
  const partiallyRefundedSubs = [
    { ...subs[0], refundedSubtotal: 60, refundedSellerAmount: 54, refundedPlatformFee: 6 },
    { ...subs[1], refundedSubtotal: 0, refundedSellerAmount: 0, refundedPlatformFee: 0 },
  ];
  const result = buildRefundAllocation({
    order: priorOrder,
    subs: partiallyRefundedSubs,
    amount: 40,
    targetSubOrderId: "sub-b",
  });
  assert.deepEqual(result.sellerAllocations.map((item) => item.subOrder), ["sub-b"]);
  assert.equal(result.sellerAllocations[0].amount, 40);
  assert.equal(result.sellerAllocations[0].sellerAmount, 36);
  assert.equal(result.sellerAllocations[0].platformFee, 4);
  assert.equal(result.deliveryAmount, 0);
});

test("rejects a targeted refund above that seller's remaining balance", () => {
  assert.throws(() => buildRefundAllocation({
    order,
    subs,
    amount: 60.01,
    targetSubOrderId: "sub-a",
  }), /exceeds the remaining amount for this cancelled seller order/);
});


test("allocates a seller-fault processing fee separately from the saved progressive commission allocation", () => {
  const feeOrder = { itemsTotal: 100, deliveryFee: 0, payment: { processingFee: 1.99 }, refunds: [] };
  const result = buildRefundAllocation({ order: feeOrder, subs, amount: 60, targetSubOrderId: "sub-a", processingFeeAmount: 1.19 });
  assert.equal(result.processingFeeAmount, 1.19);
  assert.equal(result.sellerAllocations[0].amount, 60);
  assert.equal(result.sellerAllocations[0].sellerAmount, 54);
  assert.equal(result.sellerAllocations[0].platformFee, 6);
  assert.equal(result.sellerAllocations[0].processingFeeDeduction, 1.19);
  assert.equal(60 + result.processingFeeAmount, 61.19);
});
