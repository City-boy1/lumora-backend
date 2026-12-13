[stdout cut: the last 4000 of 7176 bytes]
erviceId = require.resolve("../services/sellerPayoutTransferService");
  delete require.cache[serviceId];
  service = require("../services/sellerPayoutTransferService");
}

test.before(() => {
  process.env.PAYSTACK_SECRET_KEY = "sk_test_unit_test_key";
  process.env.PAYSTACK_AUTOMATED_PAYOUTS_MODE = "test";
  process.env.PAYSTACK_AUTOMATED_PAYOUTS_ENABLED = "true";
  installMocks();
});

test.beforeEach(() => {
  Object.assign(sub, {
    payoutStatus: "eligible", payoutTransferStatus: "not_started",
    payoutTransferReference: "", payoutTransferProviderId: "",
    refundStatus: "none", disputeLock: false,
  });
  order.refunds = [];
  providerStatus = "success";
  transferStatus = "success";
  initiateCount = 0;
  lastInitiatedReference = "";
  transferReference = "";
  simulateTimeout = false;
});

test("initiates a seller payout once and records test success only after verification", async () => {
  const result = await service.initiateEligibleSellerPayout(sub._id);
  assert.equal(result.initiated, true);
  assert.equal(result.status, "test_success");
  assert.equal(sub.payoutStatus, "test_completed");
  assert.equal(sub.payoutTransferStatus, "test_success");
  assert.equal(initiateCount, 1);
  assert.equal(lastInitiatedReference, sub.payoutTransferReference);
});

test("a repeated click cannot initiate a second payout after test success", async () => {
  await service.initiateEligibleSellerPayout(sub._id);
  const second = await service.initiateEligibleSellerPayout(sub._id);
  assert.equal(second.skipped, true);
  assert.equal(initiateCount, 1);
});

test("a dispute lock blocks payout initiation before Paystack is called", async () => {
  sub.disputeLock = true;
  const result = await service.initiateEligibleSellerPayout(sub._id);
  assert.equal(result.skipped, true);
  assert.equal(initiateCount, 0);
});

test("an active seller-specific refund blocks payout initiation", async () => {
  order.refunds = [{
    status: "processing",
    sellerAllocations: [{ subOrder: sub._id, amount: 20 }],
  }];
  const result = await service.initiateEligibleSellerPayout(sub._id);
  assert.equal(result.skipped, true);
  assert.equal(initiateCount, 0);
});

test("an uncertain provider request stays in needs_review and is not blindly retried", async () => {
  simulateTimeout = true;
  const result = await service.initiateEligibleSellerPayout(sub._id);
  assert.equal(result.needsReview, true);
  assert.equal(sub.payoutTransferStatus, "needs_review");
  assert.equal(initiateCount, 1);
  const second = await service.initiateEligibleSellerPayout(sub._id);
  assert.equal(second.skipped, true);
  assert.equal(initiateCount, 1);

});

test("a confirmed failed transfer retry reuses its original Paystack reference", async () => {
  sub.payoutTransferReference = "lumora-aaaaaaaaaaaaaaaaaaaaaaaa-deadbeef1234";
  sub.payoutTransferStatus = "failed";
  sub.payoutStatus = "eligible";
  transferStatus = "failed";
  const result = await service.retryFailedSellerPayout(sub._id);
  assert.equal(result.initiated, true);
  assert.equal(result.status, "test_success");
  assert.equal(lastInitiatedReference, "lumora-aaaaaaaaaaaaaaaaaaaaaaaa-deadbeef1234");
  assert.equal(sub.payoutStatus, "test_completed");
});

test("a dispute lock prevents a failed payout retry", async () => {
  sub.payoutTransferReference = "lumora-aaaaaaaaaaaaaaaaaaaaaaaa-deadbeef1234";
  sub.payoutTransferStatus = "failed";
  sub.payoutStatus = "eligible";
  sub.disputeLock = true;
  transferStatus = "failed";
  const result = await service.retryFailedSellerPayout(sub._id);
  assert.equal(result.skipped, true);
  assert.equal(initiateCount, 0);
});


test("automated payouts remain disabled unless explicitly enabled", async () => {
  process.env.PAYSTACK_AUTOMATED_PAYOUTS_ENABLED = "false";
  const result = await service.initiateEligibleSellerPayout(sub._id);
  assert.equal(result.skipped, true);
  assert.equal(initiateCount, 0);
  process.env.PAYSTACK_AUTOMATED_PAYOUTS_ENABLED = "true";
});