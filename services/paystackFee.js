const FEE_BPS = 195; // Ghana local Paystack rate: 1.95%

function calculateBuyerProcessingFee(baseAmount) {
  const baseCents = Math.round(Number(baseAmount) * 100);
  if (!Number.isSafeInteger(baseCents) || baseCents < 0) throw new Error("A valid non-negative GHS amount is required.");
  if (baseCents === 0) return { baseAmount: 0, processingFee: 0, totalAmount: 0, rateBps: FEE_BPS };
  const numerator = BigInt(baseCents) * 10000n;
  const denominator = BigInt(10000 - FEE_BPS);
  const grossCents = Number((numerator + denominator - 1n) / denominator);
  if (!Number.isSafeInteger(grossCents)) throw new Error("The checkout amount is too large.");
  return { baseAmount: baseCents / 100, processingFee: (grossCents - baseCents) / 100, totalAmount: grossCents / 100, rateBps: FEE_BPS };
}

function gatewayFeeFromPesewas(value) {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) return null;
  const pesewas = Number(value);
  if (!Number.isSafeInteger(pesewas) || pesewas < 0) return null;
  return pesewas / 100;
}

module.exports = { FEE_BPS, calculateBuyerProcessingFee, gatewayFeeFromPesewas };
