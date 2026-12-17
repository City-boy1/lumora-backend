function hasCartPriceChanged(priceAtSelection, currentPrice) {
  if (priceAtSelection === null || priceAtSelection === undefined) return false;
  const selectedCents = Math.round(Number(priceAtSelection) * 100);
  const currentCents = Math.round(Number(currentPrice) * 100);
  return !Number.isFinite(selectedCents) || !Number.isFinite(currentCents) || selectedCents !== currentCents;
}

module.exports = { hasCartPriceChanged };
