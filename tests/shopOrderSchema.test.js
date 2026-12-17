const test = require("node:test");
const assert = require("node:assert/strict");
const ShopOrder = require("../models/shopOrder");

test("cart cleanup idempotency marker is stored on the payment, not refund records", () => {
  assert.ok(ShopOrder.schema.path("payment.cartClearedAt"));
  assert.equal(ShopOrder.schema.path("refunds.cartClearedAt"), undefined);
});

test("Paystack initialization lease states are accepted by the order schema", () => {
  const path = ShopOrder.schema.path("payment.initializationStatus");
  assert.ok(path);
  assert.deepEqual(path.enumValues, ["not_started", "initializing", "initialized", "failed"]);
  assert.ok(ShopOrder.schema.path("payment.initializationStartedAt"));
});
