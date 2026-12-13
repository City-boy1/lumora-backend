const test = require("node:test");
const assert = require("node:assert/strict");
const Dispute = require("../models/dispute");
const SubOrder = require("../models/subOrder");

test("dispute schema supports a durable in-progress refund state", () => {
  const statuses = Dispute.schema.path("status").enumValues;
  assert.ok(statuses.includes("open"));
  assert.ok(statuses.includes("resolving_refund"));
  assert.ok(statuses.includes("resolving_split"));
  assert.ok(statuses.includes("resolved_refund"));
  assert.ok(statuses.includes("resolved_split"));
});

test("only one active or resolving dispute can exist per seller sub-order", () => {
  const indexes = Dispute.schema.indexes();
  const activeIndex = indexes.find(([keys]) => keys.subOrder === 1);
  assert.ok(activeIndex, "subOrder uniqueness index exists");
  assert.equal(activeIndex[1].unique, true);
  assert.deepEqual(activeIndex[1].partialFilterExpression, {
    status: { $in: ["open", "resolving_refund", "resolving_split"] },
  });
});

test("seller sub-orders default to an unlocked dispute state", () => {
  assert.equal(SubOrder.schema.path("disputeLock").defaultValue, false);
});
