const COMMISSION_POLICY_VERSION = "progressive_2026_12_v1";

// Marginal commission bands, applied to each unit's product price in GHS.
// First GHS 100: 10%; next GHS 400: 8%; next GHS 1,500: 6%;
// the amount above GHS 2,000: 5%.
const BANDS = [
  { limitCents: 10000, rateBps: 1000 },
  { limitCents: 50000, rateBps: 800 },
  { limitCents: 200000, rateBps: 600 },
  { limitCents: Number.POSITIVE_INFINITY, rateBps: 500 },
];

function calculateProgressiveCommission(amount) {
  const totalCents = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) {
    throw new Error("A valid non-negative GHS product amount is required.");
  }

  let remaining = totalCents;
  let platformFeeCents = 0;
  let previousLimit = 0;
  const breakdown = [];

  for (const band of BANDS) {
    if (remaining <= 0) break;
    const capacity = band.limitCents === Number.POSITIVE_INFINITY
      ? remaining
      : band.limitCents - previousLimit;
    const bandCents = Math.min(remaining, capacity);
    const feeCents = Math.round((bandCents * band.rateBps) / 10000);
    platformFeeCents += feeCents;
    breakdown.push({
      fromGhs: previousLimit / 100,
      toGhs: band.limitCents === Number.POSITIVE_INFINITY ? null : band.limitCents / 100,
      rateBps: band.rateBps,
      amountGhs: bandCents / 100,
      commissionGhs: feeCents / 100,
    });
    remaining -= bandCents;
    previousLimit = band.limitCents;
  }

  return {
    amount: totalCents / 100,
    platformFee: platformFeeCents / 100,
    sellerAmount: (totalCents - platformFeeCents) / 100,
    effectiveRateBps: totalCents ? Math.round((platformFeeCents * 10000) / totalCents) : 0,
    policyVersion: COMMISSION_POLICY_VERSION,
    breakdown,
  };
}

module.exports = { COMMISSION_POLICY_VERSION, BANDS, calculateProgressiveCommission };
