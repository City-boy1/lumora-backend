const test = require("node:test");
const assert = require("node:assert/strict");

const ORIGINAL_KEY = process.env.SELLER_PAYOUT_ENCRYPTION_KEY;
const cryptoModule = require("../services/payoutDestinationCrypto");

test("payout encryption rejects a missing key with a safe configuration error", () => {
  delete process.env.SELLER_PAYOUT_ENCRYPTION_KEY;
  assert.throws(() => cryptoModule.encrypt("account"), (error) => error.statusCode === 503 && /secure storage/.test(error.message));
});

test("payout encryption round-trips with a 32-byte hexadecimal key", () => {
  process.env.SELLER_PAYOUT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("hex");
  const encrypted = cryptoModule.encrypt("Seller Account 123");
  assert.equal(cryptoModule.decrypt(encrypted), "Seller Account 123");
});

test("payout encryption round-trips with a 32-byte base64 key", () => {
  process.env.SELLER_PAYOUT_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  const encrypted = cryptoModule.encrypt("0551234567");
  assert.equal(cryptoModule.decrypt(encrypted), "0551234567");
});

test("payout encryption detects tampering", () => {
  process.env.SELLER_PAYOUT_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("hex");
  const encrypted = cryptoModule.encrypt("private");
  const parts = encrypted.split(":");
  parts[2] = `${parts[2][0].toLowerCase() === "a" ? "b" : "a"}${parts[2].slice(1)}`;
  assert.throws(() => cryptoModule.decrypt(parts.join(":")));
});

test("restore original encryption key after tests", () => {
  if (ORIGINAL_KEY === undefined) delete process.env.SELLER_PAYOUT_ENCRYPTION_KEY;
  else process.env.SELLER_PAYOUT_ENCRYPTION_KEY = ORIGINAL_KEY;
});
