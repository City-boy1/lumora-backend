const test = require("node:test");
const assert = require("node:assert/strict");

const sub = {
  _id: "aaaaaaaaaaaaaaaaaaaaaaaa",
  order: "bbbbbbbbbbbbbbbbbbbbbbbb",
  seller: "cccccccccccccccccccccccc",
  status: "delivered",
  receivedAt: new Date("2026-12-01T10:00:00Z"),
  payoutStatus: "eligible",
  payoutTransferStatus: "not_started",
  payoutTransferReference: "",
  sellerAmount: 85,
  refundedSellerAmount: 0,
  refundStatus: "none",
  disputeLock: false,
};
const order = { payment: { status: "paid" }, refunds: [] };
const destination = {
  status: "confirmed",
  sellerConfirmedAt: new Date("2026-11-01T10:00:00Z"),
  recipientRegistrationStatus: "created",
  paystackRecipientCode: "RCP_TEST",
  paystackRecipientId: "12345",
};
let providerStatus = "success";
let initiateCount = 0;
let lastInitiatedReference = "";
let transferReference = "";
let simulateTimeout = false;
let transferStatus = "success";
let service;

function query(value) {
  return { select() { return this; }, lean: async () => value };
}

function installMocks() {
  const fakeSubOrder = {
    findById: () => query(sub),
    findOneAndUpdate: (filter, update) => {
      if ((filter.payoutStatus && filter.payoutStatus !== sub.payoutStatus) ||
          (filter.payoutTransferStatus && filter.payoutTransferStatus !== sub.payoutTransferStatus) ||
          (filter.disputeLock === true && sub.disputeLock)) return Promise.resolve(null);
      Object.assign(sub, update.$set);
      const result = Promise.resolve(sub);
      result.lean = async () => sub;
      return result;
    },
    updateOne: async (filter, update) => {
      if (filter.payoutTransferReference && filter.payoutTransferReference !== sub.payoutTransferReference) return { matchedCount: 0 };
      Object.assign(sub, update.$set);
      return { matchedCount: 1 };
    },
  };
  const fakeShopOrder = { findById: () => query(order) };
  const fakeDestination = { findOne: () => query(destination) };
  const fakeDispute = { exists: async () => null };
  const fakePayment = {
    initiateSellerTransfer: async ({ reference }) => {
      initiateCount += 1;
      if (simulateTimeout) throw new Error("simulated network timeout");
      lastInitiatedReference = reference;
      transferReference = reference;
      transferStatus = providerStatus;
      return { status: providerStatus, domain: "test", transfer_code: "TRF_TEST", reference, amount: 8500, currency: "GHS", recipient: 12345 };
    },
    verifySellerTransfer: async (reference) => ({
      status: transferStatus, domain: "test", reference,
      amount: 8500, currency: "GHS", recipient: 12345,
    }),
    fetchTransferRecipient: async () => ({ id: 12345 }),
    finalizeSellerTransfer: async () => { transferStatus = "success"; return { status: "success" }; },
  };
  const fakeNotify = { notifyFinance: async () => {} };
  const replacements = [
    ["../models/subOrder", fakeSubOrder],
    ["../models/shopOrder", fakeShopOrder],
    ["../models/dispute", fakeDispute],
    ["../models/sellerPayoutDestination", fakeDestination],
    ["../services/paymentService", fakePayment],
    ["../utils/financeNotify", fakeNotify],
  ];
  for (const [relative, exports] of replacements) {
    const id = require.resolve(relative, { paths: [__dirname] });
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }
  const serviceId = require.resolve("../services/sellerPayoutTransferService");
  delete require.cache[serviceId];
  service = require("../services/sellerPayoutTransferService");
}

test.before(() => {
  process.env.PAYSTACK_SECRET_KEY = "sk_test_unit_test_key";
  process.env.PAYOUT_MODE = "REGISTERED_AUTO";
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

test("Paystack OTP approval holds the payout until admin finalizes and verification succeeds", async () => {
  providerStatus = "otp";
  const pending = await service.initiateEligibleSellerPayout(sub._id);
  assert.equal(pending.status, "awaiting_approval");
  assert.equal(sub.payoutTransferStatus, "awaiting_approval");
  assert.equal(sub.payoutTransferProviderId, "TRF_TEST");
  assert.equal(sub.payoutStatus, "queued");
  const finalized = await service.finalizeSellerPayout(sub._id, "654321");
  assert.equal(finalized.status, "test_success");
  assert.equal(sub.payoutTransferStatus, "test_success");
  assert.equal(sub.payoutStatus, "test_completed");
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
  process.env.PAYOUT_MODE = "STARTER_PIN";
  const result = await service.executeSellerPayout({ orderId: sub.order, subOrderId: sub._id });
  assert.equal(result.manualRequired, true);
  assert.match(result.reason, /Starter businesses cannot use Transfers/);
  assert.equal(initiateCount, 0);
  process.env.PAYOUT_MODE = "REGISTERED_AUTO";
});
