.subs[1], refundedSubtotal: 0, refundedSellerAmount: 0, refundedPlatformFee: 0 },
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
