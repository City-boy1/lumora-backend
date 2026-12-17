function expectedTransferAmountPesewas({ sellerAmount = 0, refundedSellerAmount = 0, sellerFeeDeduction = 0 } = {}) {
  const values = [sellerAmount, refundedSellerAmount, sellerFeeDeduction].map(Number);
  if (!values.every(Number.isFinite)) return 0;
  const net = Math.max(0, values[0] - values[1] - values[2]);
  const amount = Math.round(net * 100);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : 0;
}

module.exports = { expectedTransferAmountPesewas };
