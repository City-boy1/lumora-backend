const test = require("node:test");
const assert = require("node:assert/strict");
const { getPayoutMode, PAYOUT_MODES } = require("../services/payoutMode");

test("defaults to Starter manual payout mode", () => {
  const old = process.env.PAYOUT_MODE;
  delete process.env.PAYOUT_MODE;
  try { assert.equal(getPayoutMode(), PAYOUT_MODES.STARTER_PIN); }
  finally { if (old !== undefined) process.env.PAYOUT_MODE = old; }
});

test("accepts Registered Auto as the only automatic payout mode", () => {
  const old = process.env.PAYOUT_MODE;
  process.env.PAYOUT_MODE = "REGISTERED_AUTO";
  try { assert.equal(getPayoutMode(), PAYOUT_MODES.REGISTERED_AUTO); }
  finally { if (old !== undefined) process.env.PAYOUT_MODE = old; else delete process.env.PAYOUT_MODE; }
});

test("rejects unknown payout mode values", () => {
  const old = process.env.PAYOUT_MODE;
  process.env.PAYOUT_MODE = "AUTOMATIC";
  try { assert.throws(() => getPayoutMode(), { code: "INVALID_PAYOUT_MODE" }); }
  finally { if (old !== undefined) process.env.PAYOUT_MODE = old; else delete process.env.PAYOUT_MODE; }
});
