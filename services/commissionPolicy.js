const COMMISSION_POLICY_VERSION = "flat_15_percent_2026_12_v1";

// Marketplace commission is a flat 15% of each product line's gross value.
// Calculate at pesewa precision and snapshot the split on the order so later
// policy changes never alter an existing order or seller payout.
const BANDS = [
  { limitCents: Number.POSITIVE_INFINITY, rateBps: 1500 },
];

function calculateProgressiveCommission(amount) {
  const totalCents = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) {
    throw new Error("A valid non-negative GHS product amount is required.");
  }

  const platformFeeCents = Math.round((totalCents * 1500) / 10000);
  const breakdown = totalCents > 0 ? [{
    fromGhs: 0,
    toGhs: null,
    rateBps: 1500,
    amountGhs: totalCents / 100,
    commissionGhs: platformFeeCents / 100,
  }] : [];

  return {
    amount: totalCents / 100,
    platformFee: platformFeeCents / 100,
    sellerAmount: (totalCents - platformFeeCents) / 100,
    effectiveRateBps: totalCents ? 1500 : 0,
    policyVersion: COMMISSION_POLICY_VERSION,
    breakdown,
  };
}

module.exports = { COMMISSION_POLICY_VERSION, BANDS, calculateProgressiveCommission };
