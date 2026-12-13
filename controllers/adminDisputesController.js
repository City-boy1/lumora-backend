[stdout cut: the last 4000 of 17370 bytes]
?sub=${dispute.subOrder}`, isRead: false, relatedOrder: dispute.order },
      ]);
    } catch (err) { console.error("dispute notification failed:", err.message); }
    return res.json({
      dispute: { _id: dispute._id, status: dispute.status, adminNote: dispute.adminNote, resolvedAt: dispute.resolvedAt },
      refund,
    });
  }

  const dispute = await Dispute.findOneAndUpdate({ _id: id, status: "open" },
    { $set: {
      status, adminNote: note.trim(), resolvedBy: req.user.id, resolvedAt: new Date(),
      resolution: {
        outcome: status === "resolved_refund" ? (refundAmount >= remainingRefundable ? "refund_full" : "refund_partial") : status === "resolved_no_action" ? "seller_paid" : "closed",
        refundAmount, returnRequired, returnDirection: returnRequired ? returnDirection : "none", returnNote, decidedAt: new Date(),
      },
    } },
    { returnDocument: "after" }).lean();
  if (!dispute) throw new HttpError(409, "This dispute was resolved by another admin. Refresh and review the latest status.");

  let refund = null;
  if (status === "resolved_refund") {
    refund = await refundSellerAllocation(sub._id, { amount: refundAmount, allowDisputeResolution: true, actorId: req.user.id, actorRole: "admin", reason: note.trim() });
    if (refund.skipped) throw new HttpError(409, refund.reason || "The refund could not be prepared.");
  } else if (["resolved_no_action", "closed"].includes(status)) {
    const hasOtherOpenDispute = await Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund"] } });
    const activeRefundForSeller = (order.refunds || []).some((item) =>
      ["pending", "processing", "needs_attention", "pending_review"].includes(item.status) &&
      (item.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id))
    );
    const failedRefundForSeller = ["processing", "needs_attention", "failed"].includes(sub.refundStatus);
    if (!hasOtherOpenDispute && order.payment?.status === "paid" && sub.status === "delivered") {
      await SubOrder.updateOne(
        { _id: sub._id, status: "delivered", payoutStatus: "held" },
        { $set: {
          disputeLock: false,
          payoutStatus: activeRefundForSeller || failedRefundForSeller ? "held" : sub.receivedAt ? "eligible" : "not_ready",
        } }
      );
    }
  }

  await logAudit(req, { action: "dispute_resolved", targetType: "dispute", targetId: dispute._id, targetLabel: `Order ${dispute.orderNumber}`, reason: dispute.adminNote, meta: { outcome: status, refundAmount: status === "resolved_refund" ? refundAmount : 0 } });
  if (status === "resolved_refund") {
    return res.json({ dispute: { _id: dispute._id, status: dispute.status, adminNote: dispute.adminNote, resolvedAt: dispute.resolvedAt }, refund });
  }
  try {
    const outcomeText = status === "resolved_refund"
      ? `was resolved with a buyer refund of GHS ${refundAmount.toFixed(2)}`
      : status === "resolved_no_action" ? "was resolved in the seller's favour; the seller balance can now be paid when eligible" : "was closed without a financial change";
    await Notification.insertMany([
      { recipient: dispute.buyer, type: "general", title: "Your reported problem was reviewed", message: `Your report on order ${dispute.orderNumber} ${outcomeText}. Note from our team: ${dispute.adminNote}`, link: `/dashboard/orders?order=${dispute.order}`, isRead: false, relatedOrder: dispute.order },
      { recipient: dispute.seller, type: "general", title: "A dispute on your order was reviewed", message: `The dispute on order ${dispute.orderNumber} ${outcomeText}. Note from our team: ${dispute.adminNote}`, link: `/dashboard/sales?sub=${dispute.subOrder}`, isRead: false, relatedOrder: dispute.order },
    ]);
  } catch (err) { console.error("dispute notification failed:", err.message); }
  res.json({ dispute: { _id: dispute._id, status: dispute.status, adminNote: dispute.adminNote, resolvedAt: dispute.resolvedAt }, refund });
});