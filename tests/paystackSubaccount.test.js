const test = require("node:test");
const assert = require("node:assert/strict");
const { createSellerSubaccount } = require("../services/paymentService");

test("creates a Ghana seller bank subaccount without applying a flat checkout commission", async () => {
  const previousKey = process.env.PAYSTACK_SECRET_KEY;
  const previousFetch = global.fetch;
  process.env.PAYSTACK_SECRET_KEY = "sk_test_mock";
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ status: true, data: { id: 17, subaccount_code: "ACCT_test123", account_name: "SELLER NAME", active: true } }) };
  };
  try {
    const result = await createSellerSubaccount({
      businessName: "Seller Store",
      accountNumber: "012345678901",
      bankCode: "230100",
      percentageCharge: 0,
      contactName: "Seller Name",
      metadata: { sellerId: "seller-1" },
    });
    assert.equal(request.url, "https://api.paystack.co/subaccount");
    const body = JSON.parse(request.options.body);
    assert.equal(body.settlement_bank, "230100");
    assert.equal(body.account_number, "012345678901");
    assert.equal(body.percentage_charge, 0);
    assert.equal(result.subaccountCode, "ACCT_test123");
  } finally {
    global.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = previousKey;
  }
});
