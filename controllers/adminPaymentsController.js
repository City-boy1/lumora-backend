[stdout cut: the last 4000 of 61711 bytes]
unds").lean();
  const current = fresh.refunds.find((item) => item.reference === refundReference);
  await logAudit(req, {
    action: "refund_reconciled_with_paystack", targetType: "order", targetId: id,
    targetLabel: "Order " + order.orderNumber, reason: "Refund status refreshed from Paystack.",
    meta: { refundReference, paystackRefundId: String(providerRefund.id || ""), providerStatus: mapped, amount: refund.amount },
  });
  res.json({ ok: true, reconciled: true, refund: current, refundStatus: fresh.payment.refundStatus });
});

exports.retryOrderRefund = asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, "order id");
  const refundReference = requireText(req.params.refundReference, { min: 8, max: 120, label: "Refund reference" });
  const accountNumber = String(req.body?.accountNumber || "").replace(/\s/g, "");
  const bankId = String(req.body?.bankId || "").trim();
  if (!/^\d{6,20}$/.test(accountNumber)) throw new HttpError(400, "Enter a valid bank account number.");
  if (!/^\d{1,10}$/.test(bankId)) throw new HttpError(400, "Choose a valid bank.");

  const order = await ShopOrder.findById(id);
  if (!order) throw new HttpError(404, "Order not found.");
  const refund = order.refunds.find((item) => item.reference === refundReference);
  if (!refund) throw new HttpError(404, "Refund record not found.");
  if (refund.status !== "needs_attention" || !refund.paystackRefundId) {
    throw new HttpError(409, "Only a refund marked as needing attention with a Paystack refund ID can be retried.");
  }

  // Atomically claim the retry so two admins cannot submit the same Paystack
  // refund twice from separate dashboard sessions.
  const bank = await listRefundBanks();
  const selectedBank = bank.find((item) => String(item.id) === bankId);
  if (!selectedBank?.code) throw new HttpError(400, "The selected bank is not available for Ghana refunds.");
  const resolved = await resolveBankAccount({ accountNumber, bankCode: selectedBank.code });

  const claimed = await ShopOrder.findOneAndUpdate(
    {
      _id: id,
      refunds: { $elemMatch: { reference: refundReference, status: "needs_attention", paystackRefundId: refund.paystackRefundId } },
    },
    { $set: { "refunds.$.status": "processing", "refunds.$.updatedAt": new Date(), "payment.refundStatus": "processing" } },
    { new: true }
  );
  if (!claimed) throw new HttpError(409, "This refund retry is already being processed. Refresh before trying again.");

  try {
    const response = await retryRefund({
      refundId: Number(refund.paystackRefundId),
      currency: "GHS",
      accountNumber: resolved.accountNumber,
      bankId,
    });
    const providerStatus = String(response?.status || "processing").toLowerCase().replace(/-/g, "_");
    const state = ["pending", "processing", "needs_attention", "processed", "failed"].includes(providerStatus)
      ? providerStatus
      : "processing";
    await exports.applyRefundEvent(refundReference, state, response);
    await logAudit(req, {
      action: "refund_retry_submitted", targetType: "order", targetId: id,
      targetLabel: `Order ${order.orderNumber}`,
      reason: "Customer bank details supplied for Paystack refund retry",
      meta: { refundReference, paystackRefundId: refund.paystackRefundId, providerStatus: state, bankName: selectedBank.name },
    });
    const fresh = await ShopOrder.findById(id).select("payment refunds").lean();
    res.status(202).json({
      ok: true,
      refund: fresh.refunds.find((item) => item.reference === refundReference),
      refundStatus: fresh.payment.refundStatus,
    });
  } catch (error) {
    // Do not automatically repeat an ambiguous provider request.
    await ShopOrder.updateOne(
      { _id: id, "refunds.reference": refundReference, "refunds.status": "processing" },
      { $set: { "refunds.$.status": "needs_attention", "refunds.$.updatedAt": new Date(), "payment.refundStatus": "needs_attention" } }
    );
    throw error;
  }
});