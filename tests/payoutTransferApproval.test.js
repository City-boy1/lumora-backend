const test = require("node:test");
const assert = require("node:assert/strict");
const { expectedTransferAmountPesewas } = require("../services/payoutTransferApproval");

test("transfer approval amount subtracts refunds and seller fee deductions", () => {
  assert.equal(expectedTransferAmountPesewas({
    sellerAmount: 100,
    refundedSellerAmount: 20,
    sellerFeeDeduction: 5,
  }), 7500);
});

test("transfer approval amount supports no deductions", () => {
  assert.equal(expectedTransferAmountPesewas({ sellerAmount: 100 }), 10000);
});

test("transfer approval amount rounds to pesewas", () => {
  assert.equal(expectedTransferAmountPesewas({ sellerAmount: 12.345 }), 1235);
});

test("transfer approval amount never becomes negative or accepts invalid values", () => {
  assert.equal(expectedTransferAmountPesewas({ sellerAmount: 10, refundedSellerAmount: 8, sellerFeeDeduction: 3 }), 0);
  assert.equal(expectedTransferAmountPesewas({ sellerAmount: "not-a-number" }), 0);
});
