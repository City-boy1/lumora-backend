const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const sellerA = {
  _id: "aaaaaaaaaaaaaaaaaaaaaaaa", order: "bbbbbbbbbbbbbbbbbbbbbbbb",
  seller: "cccccccccccccccccccccccc", status: "cancelled", payoutStatus: "eligible",
  payoutTransferStatus: "not_started", payoutTransferReference: "",
  subtotal: 60, sellerAmount: 54, platformFee: 6, refundedSubtotal: 0,
  refundedSellerAmount: 0, refundedPlatformFee: 0, refundStatus: "none", sellerFault: false,
  disputeLock: false, store: { name: "Store A" },
};
const sellerB = {
  _id: "dddddddddddddddddddddddd", order: sellerA.order,
  seller: "eeeeeeeeeeeeeeeeeeeeeeee", status: "delivered", payoutStatus: "eligible",
  payoutTransferStatus: "not_started", payoutTransferReference: "",
  subtotal: 40, sellerAmount: 36, platformFee: 4, refundedSubtotal: 0,
  refundedSellerAmount: 0, refundedPlatformFee: 0, refundStatus: "none",
  disputeLock: false, store: { name: "Store B" },
};
const order = {
  _id: sellerA.order, buyer: "ffffffffffffffffffffffff", orderNumber: "LM-100",
  itemsTotal: 100, deliveryFee: 0, grandTotal: 100,
  payment: { status: "paid", reference: "pay_ref_1", amount: 101.99, processingFee: 1.99, refundReservedAmount: 0, refundedAmount: 0 },
  refunds: [],
};
let disputeState = null;
let providerMode = "pending";
let createCalls = 0;
let notificationCalls = 0;
let service;

function query(value) {
  return {
    select() { return this; },
    session() { return this; },
    lean: async () => value,
  };
}

function installMocks() {
  const fakeSubOrder = {
    findById: (id) => query(String(id) === String(sellerA._id) ? sellerA : sellerB),
    find: () => query([sellerA, sellerB]),
    findOneAndUpdate: async (filter, update) => {
      const lockMatches = filter.disputeLock === true
        ? sellerA.disputeLock === true
        : sellerA.disputeLock !== true;
      if (filter._id !== sellerA._id || ["queued", "paid"].includes(sellerA.payoutStatus) ||
          !lockMatches || !["not_started", "failed"].includes(sellerA.payoutTransferStatus) ||
          !["none", "failed"].includes(sellerA.refundStatus)) return null;
      Object.assign(sellerA, update.$set);
      return sellerA;
    },
    findOne: () => query(sellerA),
    updateOne: async (filter, update) => {
      Object.assign(sellerA, update.$set);
      return { matchedCount: 1 };
    },
  };
  const fakeShopOrder = {
    findById: () => query(order),
    findOneAndUpdate: async (_filter, update) => {
      if (update.$inc) {
        order.payment.refundReservedAmount = (order.payment.refundReservedAmount || 0) + update.$inc["payment.refundReservedAmount"];
      }
      if (update.$set) Object.assign(order.payment, update.$set);
      if (update.$push?.refunds) order.refunds.push(update.$push.refunds);
      return order;
    },
    updateOne: async (_filter, update) => {
      const refund = order.refunds[0];
      if (refund && update.$set?.["refunds.$.status"]) {
        refund.status = update.$set["refunds.$.status"];
      }
      if (refund && update.$set?.["refunds.$.updatedAt"]) refund.updatedAt = update.$set["refunds.$.updatedAt"];
      if (update.$set?.["payment.refundStatus"]) order.payment.refundStatus = update.$set["payment.refundStatus"];
      return { matchedCount: 1 };
    },
  };
  const fakeDispute = { exists: async () => disputeState };
  const fakeNotification = { insertMany: async (rows) => { notificationCalls += rows.length; } };
  const fakePayment = {
    createRefund: async (args) => {
      createCalls += 1;
      if (providerMode === "timeout") throw new Error("simulated timeout");
      return { status: "pending", id: "RFND_TEST", reference: args.reference };
    },
    fetchRefundByReference: async () => null,
  };
  const fakeAdminPayments = {
    applyRefundEvent: async (reference, status) => {
      const refund = order.refunds.find((item) => item.reference === reference);
      if (refund) refund.status = status;
      sellerA.refundStatus = status === "pending" ? "processing" : status;
      sellerA.refundReference = reference;
      sellerA.payoutStatus = "held";
      return order;
    },
  };
  const fakeMongoose = {
    ...mongoose,
    startSession: async () => ({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    }),
  };
  const replacements = [
    ["../models/subOrder", fakeSubOrder],
    ["../models/shopOrder", fakeShopOrder],
    ["../models/dispute", fakeDispute],
    ["../models/notification", fakeNotification],
    ["../services/paymentService", fakePayment],
    ["../controllers/adminPaymentsController", fakeAdminPayments],
    ["mongoose", fakeMongoose],
  ];
  for (const [relative, exports] of replacements) {
    const id = require.resolve(relative, { paths: [__dirname] });
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }
  const serviceId = require.resolve("../services/sellerOrderRefundService");
  delete require.cache[serviceId];
  service = require("../services/sellerOrderRefundService");
}

test.before(() => installMocks());

test.beforeEach(() => {
  Object.assign(sellerA, {
    status: "cancelled", payoutStatus: "eligible", payoutTransferStatus: "not_started",
    payoutTransferReference: "", refundStatus: "none", refundReference: "",
    refundedSubtotal: 0, refundedSellerAmount: 0, refundedPlatformFee: 0, disputeLock: false,
  });
  Object.assign(sellerB, {
    status: "delivered", payoutStatus: "eligible", refundStatus: "none",
    refundedSubtotal: 0, refundedSellerAmount: 0, refundedPlatformFee: 0,
  });
  order.refunds = [];
  order.payment.refundReservedAmount = 0;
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
