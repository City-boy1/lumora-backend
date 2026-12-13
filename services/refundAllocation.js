const { HttpError } = require("../utils/validate");

// Allocate money in integer pesewas using largest remainders so every
// allocation reconciles exactly to the Paystack refund amount.
function allocateCents(totalCents, rows) {
  const totalWeight = rows.reduce((sum, row) => sum + Math.max(0, Number(row.weightCents) || 0), 0);
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) throw new HttpError(400, "Invalid refund amount.");
  if (!totalCents || !totalWeight || !rows.length) return rows.map(() => 0);
  const parts = rows.map((row, index) => {
    const exact = totalCents * Math.max(0, Number(row.weightCents) || 0) / totalWeight;
    return { index, cents: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let left = totalCents - parts.reduce((sum, part) => sum + part.cents, 0);
  parts.sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; i < left; i += 1) parts[i % parts.length].cents += 1;
  parts.sort((a, b) => a.index - b.index);
  return parts.map((part) => part.cents);
}

function buildRefundAllocation({ order, subs, amount, targetSubOrderId = null, processingFeeAmount = 0 }) {
  const cents = Math.round(Number(amount) * 100);
  const processingFeeCents = Math.round(Number(processingFeeAmount || 0) * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0 || !Number.isSafeInteger(processingFeeCents) || processingFeeCents < 0) throw new HttpError(400, "Refund amount must be positive.");
  const processedRefunds = (order.refunds || []).filter((refund) => refund.status === "processed");
  const alreadyProductRefunded = processedRefunds.reduce((sum, refund) =>
    sum + (refund.sellerAllocations || []).reduce((inner, allocation) => inner + Math.round(Number(allocation.amount || 0) * 100), 0), 0);
  const alreadyDeliveryRefunded = processedRefunds.reduce((sum, refund) =>
    sum + Math.round(Number(refund.deliveryAmount || 0) * 100), 0);
  const remainingProductCents = Math.max(0, Math.round(Number(order.itemsTotal || 0) * 100) - alreadyProductRefunded);
  const remainingDeliveryCents = Math.max(0, Math.round(Number(order.deliveryFee || 0) * 100) - alreadyDeliveryRefunded);
  const targetSub = targetSubOrderId
    ? subs.find((sub) => String(sub._id) === String(targetSubOrderId))
    : null;
  if (targetSubOrderId && !targetSub) throw new HttpError(404, "The seller order for this refund was not found.");
  const targetRemainingCents = targetSub
    ? Math.max(0, Math.round((Number(targetSub.subtotal || 0) - Number(targetSub.refundedSubtotal || 0)) * 100))
    : remainingProductCents;
  if (targetSub && cents > targetRemainingCents) {
    throw new HttpError(409, "The refund exceeds the remaining amount for this cancelled seller order.");
  }
  if (!targetSub && cents > remainingProductCents + remainingDeliveryCents) {
    throw new HttpError(409, "The refund exceeds the remaining product and delivery balances.");
  }

  const productCents = targetSub ? cents : Math.min(cents, remainingProductCents);
  const deliveryCents = targetSub ? 0 : cents - productCents;
  const allocationSubs = targetSub ? [targetSub] : subs;
  const weights = allocationSubs.map((sub) => ({
    weightCents: Math.max(0, Math.round((Number(sub.subtotal || 0) - Number(sub.refundedSubtotal || 0)) * 100)),
  }));
  const sellerProductCents = allocateCents(productCents, weights);
  const feeWeights = allocationSubs.map((sub) => ({ weightCents: Math.max(0, Math.round(Number(sub.subtotal || 0) * 100)) }));
  const sellerFeeCents = processingFeeCents ? allocateCents(processingFeeCents, feeWeights) : allocationSubs.map(() => 0);
  const allocations = allocationSubs.map((sub, index) => {
    const allocationCents = sellerProductCents[index];
    const remainingSubtotalCents = Math.max(0, Math.round((Number(sub.subtotal || 0) - Number(sub.refundedSubtotal || 0)) * 100));
    const remainingSellerCents = Math.max(0, Math.round((Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0)) * 100));
    const remainingFeeCents = Math.max(0, Math.round((Number(sub.platformFee || 0) - Number(sub.refundedPlatformFee || 0)) * 100));
    const sellerRefundCents = remainingSubtotalCents
      ? Math.min(remainingSellerCents, Math.round(allocationCents * remainingSellerCents / remainingSubtotalCents))
      : 0;
    const feeRefundCents = Math.min(remainingFeeCents, allocationCents - sellerRefundCents);
    if (sellerRefundCents + feeRefundCents !== allocationCents) {
      throw new HttpError(409, "The seller refund allocation does not reconcile. This refund needs finance review.");
    }
    return {
      subOrder: sub._id,
      seller: sub.seller,
      storeName: sub.store?.name || "Store",
      amount: allocationCents / 100,
      sellerAmount: sellerRefundCents / 100,
      platformFee: feeRefundCents / 100,
      processingFeeDeduction: sellerFeeCents[index] / 100,
    };
  }).filter((allocation) => allocation.amount > 0);

  const allocatedProductCents = allocations.reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
  if (allocatedProductCents !== productCents || allocatedProductCents + deliveryCents !== cents) {
    throw new HttpError(409, "The refund allocation does not reconcile. This refund needs finance review.");
  }
  return { sellerAllocations: allocations, deliveryAmount: deliveryCents / 100, processingFeeAmount: processingFeeCents / 100 };
}

module.exports = { allocateCents, buildRefundAllocation };
