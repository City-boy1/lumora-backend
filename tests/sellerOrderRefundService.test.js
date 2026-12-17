0;
  order.payment.refundedAmount = 0;
  disputeState = null;
  providerMode = "pending";
  createCalls = 0;
  notificationCalls = 0;
});

test("automatic cancellation refund reserves only the cancelled seller allocation", async () => {
  const result = await service.refundSellerAllocation(sellerA._id);
  assert.equal(result.initiated, true);
  assert.equal(result.status, "pending");
  assert.equal(createCalls, 1);
  assert.equal(order.refunds[0].amount, 60);
  assert.deepEqual(order.refunds[0].sellerAllocations.map((item) => item.subOrder), [sellerA._id]);
  assert.equal(sellerA.refundStatus, "processing");
  assert.equal(sellerA.payoutStatus, "held");
  assert.equal(sellerB.payoutStatus, "eligible");
  assert.equal(order.payment.refundReservedAmount, 60);
  assert.equal(notificationCalls, 2);
});

test("an existing active refund is returned instead of submitted twice", async () => {
  order.refunds.push({
    reference: "existing-ref", status: "processing",
    sellerAllocations: [{ subOrder: sellerA._id, amount: 60 }],
  });
  const result = await service.refundSellerAllocation(sellerA._id);
  assert.equal(result.existing, true);
  assert.equal(result.reference, "existing-ref");
  assert.equal(createCalls, 0);
});

test("a dispute refund requires a staged dispute and does not send duplicate cancellation notices", async () => {
  sellerA.status = "delivered";
  sellerA.payoutStatus = "held";
  sellerA.disputeLock = true;
  disputeState = true;
  const result = await service.refundSellerAllocation(sellerA._id, {
    amount: 20, allowDisputeResolution: true, actorRole: "admin",
  });
  assert.equal(result.initiated, true);
  assert.equal(result.status, "pending");
  assert.equal(order.refunds[0].amount, 20);
  assert.equal(sellerA.payoutStatus, "held");
  assert.equal(sellerB.payoutStatus, "eligible");
  assert.equal(notificationCalls, 0);
});

test("an ambiguous Paystack refund remains reserved and is not blindly resubmitted", async () => {
  providerMode = "timeout";
  const result = await service.refundSellerAllocation(sellerA._id);
  assert.equal(result.needsReview, true);
  assert.equal(result.status, "needs_attention");
  assert.equal(createCalls, 1);
  assert.equal(order.payment.refundReservedAmount, 60);
  assert.equal(order.refunds[0].status, "needs_attention");
  assert.equal(sellerA.refundStatus, "needs_attention");
  assert.equal(sellerB.payoutStatus, "eligible");
});


test("seller-fault cancellation refunds the allocated Paystack fee and records the seller deduction", async () => {
  sellerA.sellerFault = true;
  const result = await service.refundSellerAllocation(sellerA._id);
  assert.equal(result.initiated, true);
  assert.equal(order.refunds[0].amount, 61.19);
  assert.equal(order.refunds[0].processingFeeAmount, 1.19);
  assert.equal(order.refunds[0].sellerAllocations[0].amount, 60);
  assert.equal(order.refunds[0].sellerAllocations[0].processingFeeDeduction, 1.19);
  assert.equal(order.payment.refundReservedAmount, 61.19);
});
