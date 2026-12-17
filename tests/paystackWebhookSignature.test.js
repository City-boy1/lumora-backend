const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { verifyWebhookSignature } = require("../services/paymentService");

test("accepts a valid Paystack HMAC-SHA512 signature for the exact raw body", () => {
  const old = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = "sk_test_webhook_signature_unit_test";
  try {
    const body = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference: "LUMORA-TEST-1234567890" } }));
    const signature = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
    assert.equal(verifyWebhookSignature(body, { "paystack-signature": signature }), true);
  } finally {
    if (old === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = old;
  }
});

test("rejects a tampered body, malformed signature and missing secret", () => {
  const old = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = "sk_test_webhook_signature_unit_test";
  try {
    const body = Buffer.from('{"event":"charge.success"}');
    const signature = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
    assert.equal(verifyWebhookSignature(Buffer.from('{"event":"charge.failed"}'), { "paystack-signature": signature }), false);
    assert.equal(verifyWebhookSignature(body, { "paystack-signature": "not-a-signature" }), false);
    delete process.env.PAYSTACK_SECRET_KEY;
    assert.equal(verifyWebhookSignature(body, { "paystack-signature": signature }), false);
  } finally {
    if (old === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = old;
  }
});
