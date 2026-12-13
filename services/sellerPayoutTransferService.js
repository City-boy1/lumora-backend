[stdout cut: the last 4000 of 22676 bytes]
utTransferStatus)) {
    return { reconciled: false, reason: "No uncertain or processing transfer exists." };
  }
  const transfer = await verifySellerTransfer(sub.payoutTransferReference);
  const status = String(transfer?.status || "").toLowerCase();
  if (["success", "successful"].includes(status)) {
    const testMode = isTestMode();
    const verifiedDomain = String(transfer?.domain || "").toLowerCase();
    if ((testMode && verifiedDomain && verifiedDomain !== "test") || (!testMode && verifiedDomain === "test")) {
      return { reconciled: false, reason: "Paystack transfer domain does not match the configured mode. Manual review is required." };
    }
    if (!(await transferMatchesExpectedSeller(sub, transfer))) {
      await SubOrder.updateOne({ _id: subOrderId, payoutTransferReference: sub.payoutTransferReference }, { $set: { payoutTransferStatus: "needs_review", payoutTransferUpdatedAt: new Date(), payoutTransferFailureReason: "Paystack success did not match the expected seller, amount, currency or recipient." } });
      return { reconciled: false, status: "needs_review", reason: "Transfer details did not match LUMORA records. Seller was not marked paid." };
    }
    await SubOrder.updateOne({ _id: subOrderId, payoutTransferReference: sub.payoutTransferReference }, {
      $set: {
        payoutTransferStatus: testMode ? "test_success" : "success",
        payoutStatus: testMode ? "test_completed" : "paid",
        ...(testMode ? {} : { payoutPaidAt: new Date() }),
        payoutTransferUpdatedAt: new Date(),
        payoutTransferDomain: verifiedDomain,
        payoutTransferFailureReason: "",
        ...(testMode ? { payoutNote: "Paystack test transfer succeeded. No real money was transferred." } : {}),
      },
    });
    const { notifyFinance } = require("../utils/financeNotify");
    if (sub.payoutTransferStatus !== (testMode ? "test_success" : "success")) await notifyFinance({ subOrderId, stage: testMode ? "payout_test_success" : "payout_success" });
    return { reconciled: true, status: "success" };
  }
  if (status === "otp") {
    await SubOrder.updateOne({ _id: subOrderId, payoutTransferReference: sub.payoutTransferReference }, {
      $set: { payoutTransferStatus: "awaiting_approval", payoutTransferUpdatedAt: new Date(), payoutTransferFailureReason: "Paystack requires an additional approval before this transfer can proceed." },
    });
    return { reconciled: true, status: "awaiting_approval" };
  }
  if (["failed", "reversed", "abandoned", "rejected", "blocked"].includes(status)) {
    await SubOrder.updateOne({ _id: subOrderId, payoutTransferReference: sub.payoutTransferReference }, {
      $set: { payoutTransferStatus: "failed", payoutStatus: "eligible", payoutTransferUpdatedAt: new Date(), payoutTransferFailureReason: String(transfer?.reason || status).slice(0, 300) },
    });
    const { notifyFinance } = require("../utils/financeNotify");
    if (sub.payoutTransferStatus !== "failed") await notifyFinance({ subOrderId, stage: "payout_failed", reason: transfer?.reason || status });
    return { reconciled: true, status: "failed" };
  }
  await SubOrder.updateOne({ _id: subOrderId, payoutTransferReference: sub.payoutTransferReference }, {
    $set: { payoutTransferStatus: "processing", payoutTransferUpdatedAt: new Date() },
  });
  return { reconciled: true, status: "processing" };
}


async function reconcileSellerPayoutByReference(reference) {
  const sub = await SubOrder.findOne({ payoutTransferReference: reference }).select("_id payoutTransferStatus").lean();
  if (!sub) return { reconciled: false, reason: "No LUMORA payout uses this transfer reference." };
  if (["success", "test_success", "failed"].includes(sub.payoutTransferStatus)) return { reconciled: true, status: sub.payoutTransferStatus };
  return reconcileSellerPayout(sub._id);
}

module.exports = { initiateEligibleSellerPayout, retryFailedSellerPayout, finalizeSellerPayout, reconcileSellerPayout, reconcileSellerPayoutByReference };