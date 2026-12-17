function calculateDisputeRefund({ remainingAmount, splitMode = "amount", buyerSharePercent = 50, refundAmount, commissionBps = 1500, platformFeeRemaining }) {
  const remainingCents = Math.round(Number(remainingAmount) * 100);
  if (!Number.isSafeInteger(remainingCents) || remainingCents <= 0) throw new Error("No refundable seller balance remains.");
  let refundCents;
  if (splitMode === "equal") refundCents = Math.round(remainingCents / 2);
  else if (splitMode === "ratio") {
    const percent = Number(buyerSharePercent);
    if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) throw new Error("Buyer share must be between 1% and 99%.");
    refundCents = Math.round(remainingCents * percent / 100);
  } else if (splitMode === "amount") refundCents = Math.round(Number(refundAmount) * 100);
  else throw new Error("Choose a valid dispute split.");
  if (!Number.isSafeInteger(refundCents) || refundCents <= 0 || refundCents > remainingCents) throw new Error("Refund amount must be within the remaining seller balance.");

  const sellerGrossCents = remainingCents - refundCents;
  let commissionCents;
  if (platformFeeRemaining !== undefined && platformFeeRemaining !== null) {
    const feeCents = Math.round(Number(platformFeeRemaining) * 100);
    if (!Number.isSafeInteger(feeCents) || feeCents < 0 || feeCents > remainingCents) throw new Error("Invalid remaining platform commission snapshot.");
    commissionCents = remainingCents
      ? Math.min(sellerGrossCents, Math.round(sellerGrossCents * feeCents / remainingCents))
      : 0;
  } else {
    const bps = Number(commissionBps);
    if (!Number.isInteger(bps) || bps < 0 || bps > 10000) throw new Error("Invalid platform commission.");
    commissionCents = Math.min(sellerGrossCents, Math.round(sellerGrossCents * bps / 10000));
  }

  const sellerGrossRemainder = sellerGrossCents / 100;
  const platformCommission = commissionCents / 100;
  const sellerNetPayout = (sellerGrossCents - commissionCents) / 100;
  return {
    refundAmount: refundCents / 100,
    buyerShareAmount: refundCents / 100,
    sellerShareAmount: sellerGrossRemainder,
    sellerGrossRemainder,
    platformCommission,
    sellerNetPayout,
    splitMode,
    buyerSharePercent: splitMode === "equal" ? 50 : splitMode === "ratio" ? Number(buyerSharePercent) : null,
  };
}
module.exports = { calculateDisputeRefund };
