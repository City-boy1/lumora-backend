 }, disputeLock: { $ne: true } },
    { $set: { disputeLock: true, payoutStatus: "held" } },
    { returnDocument: "after" }
  ).lean();
  if (!locked) {
    await Dispute.updateOne({ _id: id, status: "resolving_split" }, { $set: { status: "open" }, $unset: { resolution: 1 } });
    throw new HttpError(409, "Seller payout could not be locked. Refresh and retry.");
  }

  let refund = null;
  if (split.buyerShareAmount > 0) {
    refund = await refundSellerAllocation(sub._id, {
      amount: split.buyerShareAmount,
      allowDisputeResolution: true,
      actorId: req.user.id,
      actorRole: "admin",
      reason: note,
    });
    if (refund.skipped) {
      await Dispute.updateOne({ _id: id, status: "resolving_split" }, { $set: { status: "open" }, $unset: { resolution: 1 } });
      await SubOrder.updateOne({ _id: sub._id, disputeLock: true }, { $set: { disputeLock: false, payoutStatus: "held" } });
      throw new HttpError(409, refund.reason || "Paystack refund could not be prepared. The seller balance remains held.");
    }
    await Dispute.updateOne(
      { _id: id, status: "resolving_split" },
      { $set: { "resolution.refundReference": refund.reference || "" } }
    );
    const latestOrder = await ShopOrder.findById(order._id).lean();
    const latestRefund = (latestOrder?.refunds || []).find((item) => item.reference === refund.reference);
    if (latestRefund?.status !== "processed") {
      await logAudit(req, { action: "dispute_split_staged", targetType: "dispute", targetId: id, targetLabel: "Order " + current.orderNumber, reason: note,
        meta: { buyerShareAmount: split.buyerShareAmount, sellerShareAmount: split.sellerShareAmount, platformCommission: split.platformCommission, sellerNetPayout: split.sellerNetPayout, refundReference: refund.reference || "", refundStatus: latestRefund?.status || refund.status || "processing" } });
      const message = latestRefund?.status === "failed" || refund.status === "failed"
        ? "Paystack could not complete the buyer refund. In STARTER_PIN mode, use the manual refund action in Payments after sending the buyer's money externally. Seller payout remains held."
        : "Buyer refund submitted. Seller payout remains held until Paystack confirms the refund.";
      return res.status(202).json({ ok: true, status: "resolving_split", split, refund: { ...refund, status: latestRefund?.status || refund.status }, message });
    }
  }

  const result = await exports.finalizeSplitDispute(id);
  await logAudit(req, { action: "dispute_split_resolved", targetType: "dispute", targetId: id, targetLabel: "Order " + current.orderNumber, reason: note,
    meta: { buyerShareAmount: split.buyerShareAmount, sellerShareAmount: split.sellerShareAmount, platformCommission: split.platformCommission, sellerNetPayout: split.sellerNetPayout, refundReference: refund?.reference || "" } });
  return res.status(200).json({ ok: true, status: "resolved_split", split, refund, payout: result.payout || null });
});
