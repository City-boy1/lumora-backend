const crypto = require("crypto");
const ShopOrder = require("../models/shopOrder");
const SubOrder = require("../models/subOrder");
const Dispute = require("../models/dispute");
const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const { initiateSellerTransfer, finalizeSellerTransfer, verifySellerTransfer, fetchTransferRecipient } = require("./paymentService");

const { PAYOUT_MODES, getPayoutMode } = require("./payoutMode");
const isTestMode = () => (process.env.PAYSTACK_SECRET_KEY || "").startsWith("sk_test_");
const ENABLED = () => getPayoutMode() === PAYOUT_MODES.REGISTERED_AUTO && /^sk_(test|live)_/.test(process.env.PAYSTACK_SECRET_KEY || "");

function minorUnits(amount) {
  const value = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("Seller payout amount is invalid.");
  return value;
}

async function transferMatchesExpectedSeller(sub, transfer) {
  if (!sub || sub.disputeLock || sub.refundStatus === "failed" || String(transfer?.reference || "") !== String(sub.payoutTransferReference || "") ||
      Number(transfer?.amount) !== minorUnits(Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0) - Number(sub.sellerFeeDeduction || 0))) ||
      String(transfer?.currency || "").toUpperCase() !== "GHS") return false;
  const [order, destination, dispute] = await Promise.all([
    ShopOrder.findById(sub.order).select("payment.status").lean(),
    SellerPayoutDestination.findOne({ seller: sub.seller }).select("+paystackRecipientCode +paystackRecipientId").lean(),
    Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund", "resolving_split"] } }),
  ]);
  if (!order || order.payment?.status !== "paid" || dispute || !destination || destination.status !== "confirmed" || !destination.sellerConfirmedAt) return false;
  let expectedRecipient = String(destination.paystackRecipientId || "");
  if (!expectedRecipient) {
    const recipient = await fetchTransferRecipient(String(destination.paystackRecipientCode || ""));
    expectedRecipient = recipient?.id != null ? String(recipient.id) : "";
    if (!expectedRecipient) return false;
    await SellerPayoutDestination.updateOne({ _id: destination._id }, { $set: { paystackRecipientId: expectedRecipient } });
  }
  const actualRecipient = transfer?.recipient && typeof transfer.recipient === "object" ? transfer.recipient.id : transfer?.recipient;
  return String(actualRecipient || "") === expectedRecipient;
}

async function eligibleSnapshot(subOrderId) {
  const sub = await SubOrder.findById(subOrderId).lean();
  if (!sub || sub.disputeLock || sub.payoutStatus !== "eligible" || sub.status !== "delivered" || !sub.receivedAt || sub.refundStatus === "failed") return null;
  const [order, destination, dispute] = await Promise.all([
    ShopOrder.findById(sub.order).select("payment.status refunds").lean(),
    SellerPayoutDestination.findOne({ seller: sub.seller }).select("+paystackRecipientCode").lean(),
    Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund"] } }),
  ]);
  if (!order || order.payment?.status !== "paid" ||
      dispute || !destination || destination.status !== "confirmed" ||
      !destination.sellerConfirmedAt ||
      destination.recipientRegistrationStatus !== "created" ||
      !destination.paystackRecipientCode) return null;
  const activeRefundForThisSeller = (order.refunds || []).some((refund) =>
    ["pending", "processing", "needs_attention", "pending_review"].includes(refund.status) &&
    (refund.sellerAllocations || []).some((allocation) => String(allocation.subOrder) === String(sub._id))
  );
  if (activeRefundForThisSeller) return null;
  const net = Math.max(0, Number(sub.sellerAmount || 0) - Number(sub.refundedSellerAmount || 0) - Number(sub.sellerFeeDeduction || 0));
  if (net <= 0) return null;
  return { sub, destination, amount: minorUnits(net) };
}

// Initiate once. An ambiguous API result is never blindly retried: the stable
// reference is persisted first and must be reconciled with Paystack.
async function initiateEligibleSellerPayout(subOrderId) {
  if (!ENABLED()) return { skipped: true, reason: "Paystack automatic transfers require PAYOUT_MODE=REGISTERED_AUTO and a valid Paystack key." };
  const snapshot = await eligibleSnapshot(subOrderId);
  if (!snapshot) return { skipped: true, reason: "Payout is not eligible or the seller destination is not approved." };

  const reference = `lumora-${String(snapshot.sub._id).toLowerCase()}-${crypto.randomBytes(6).toString("hex")}`;
  const claim = await SubOrder.findOneAndUpdate({
    _id: snapshot.sub._id,
    payoutStatus: "eligible",
    disputeLock: { $ne: true },
    payoutTransferStatus: "not_started",
    payoutTransferReference: "",
    refundStatus: { $in: ["none", "failed"] },
    status: "delivered",
    receivedAt: { $ne: null },
  }, {
    $set: {
      payoutStatus: "queued",
      payoutTransferStatus: "initiating",
      payoutTransferReference: reference,
      payoutTransferAttemptedAt: new Date(),
      payoutTransferUpdatedAt: new Date(),
      payoutTransferFailureReason: "",
    },
  }, { new: true });
  if (!claim) return { skipped: true, reason: "Another worker claimed this payout or it is no longer eligible." };

  try {
    const result = await initiateSellerTransfer({
      amount: snapshot.amount,
      recipientCode: snapshot.destination.paystackRecipientCode,
      reference,
      reason: `LUMORA seller settlement ${String(snapshot.sub._id)}`,
    });
    const status = String(result?.status || "").toLowerCase();
    const responseDomain = String(result?.domain || "").toLowerCase();
    const configuredTest = isTestMode();
    if (configuredTest && responseDomain && responseDomain !== "test") throw new Error("Paystack transfer response was not from the test domain.");
    if (!configuredTest && responseDomain === "test") throw new Error("Paystack returned a test transfer while live mode was selected.");
    let next = ["success", "successful"].includes(status) ? "success"
      : ["failed", "reversed", "abandoned", "rejected", "blocked"].includes(status) ? "failed"
      : status === "otp" ? "awaiting_approval" : "processing";
    if (next === "success") {
      const verified = await verifySellerTransfer(reference);
      const verifiedSuccess = ["success", "successful"].includes(String(verified?.status || "").toLowerCase()) &&
        await transferMatchesExpectedSeller({ ...snapshot.sub, payoutTransferReference: reference }, verified);
      const verifiedDomain = String(verified?.domain || "").toLowerCase();
      if (configuredTest && verifiedDomain && verifiedDomain !== "test") throw new Error("Transfer verification returned an unexpected domain.");
      if (!configuredTest && verifiedDomain === "test") throw new Error("Transfer verification returned test mode for a live payout.");
      next = verifiedSuccess ? (isTestMode() ? "test_success" : "success") : "needs_review";
    }
    await SubOrder.updateOne(
      { _id: claim._id, payoutTransferReference: reference, payoutTransferStatus: "initiating" },
      { $set: {
        payoutTransferStatus: next,
        payoutTransferProviderId: result?.transfer_code || (result?.id != null ? String(result.id) : ""),
        payoutTransferDomain: responseDomain,
        payoutTransferUpdatedAt: new Date(),
        ...(next === "success" ? { payoutStatus: "paid", payoutPaidAt: new Date(), payoutNote: "Confirmed by Paystack transfer response." } : {}),
        ...(next === "test_success" ? { payoutStatus: "test_completed", payoutNote: "Paystack test transfer succeeded. No real money was transferred." } : {}),
        ...(next === "failed" ? { payoutStatus: "eligible", payoutTransferFailureReason: String(result?.reason || "Paystack reported transfer failure.").slice(0, 300) } : {}),
      } }
    );
    const { notifyFinance } = require("../utils/financeNotify");
    if (next === "success") await notifyFinance({ subOrderId: claim._id, stage: "payout_success" });
    else if (next === "test_success") await notifyFinance({ subOrderId: claim._id, stage: "payout_test_success" });
    else if (next === "failed" || next === "needs_review") await notifyFinance({ subOrderId: claim._id, stage: "payout_failed", reason: result?.reason || "Paystack transfer verification needs review." });
    else if (next === "awaiting_approval") await notifyFinance({ subOrderId: claim._id, stage: "payout_failed", reason: "Paystack requires transfer approval. Automated payout is paused until the approval is completed." });
    else await notifyFinance({ subOrderId: claim._id, stage: "payout_processing" });
    return { initiated: true, reference, status: next };
  } catch (error) {
    // Request may have reached Paystack despite a timeout. Leave the payout
    // locked for verification; never generate a second reference automatically.
    await SubOrder.updateOne(
      { _id: claim._id, payoutTransferReference: reference, payoutTransferStatus: "initiating" },
      { $set: {
        payoutTransferStatus: "needs_review",
        payoutTransferUpdatedAt: new Date(),
        payoutTransferFailureReason: "Paystack response was uncertain. Reconcile this exact reference before retrying.",
      } }
    );
    const { notifyFinance } = require("../utils/financeNotify");
    await notifyFinance({ subOrderId: claim._id, stage: "payout_failed", reason: "Transfer response was uncertain; admin reconciliation is required." });
    return { initiated: false, needsReview: true, reference };
  }
}


async function retryFailedSellerPayout(subOrderId) {
  if (!ENABLED()) return { skipped: true, reason: "Automated payouts are disabled for the configured Paystack mode." };
  const previous = await SubOrder.findById(subOrderId).lean();
  if (!previous || previous.payoutTransferStatus !== "failed" || previous.payoutStatus !== "eligible" || !previous.payoutTransferReference) {
    return { skipped: true, reason: "Only a confirmed failed transfer can be retried." };
  }
  const snapshot = await eligibleSnapshot(subOrderId);
  if (!snapshot) return { skipped: true, reason: "Payout eligibility, seller email or approved destination must be rechecked first." };
  const verified = await verifySellerTransfer(previous.payoutTransferReference);
  const providerStatus = String(verified?.status || "").toLowerCase();
  if (!["failed", "reversed", "abandoned", "rejected", "blocked"].includes(providerStatus)) {
    return { skipped: true, reason: "Paystack has not confirmed that the previous transfer failed. No retry was sent." };
  }
  const providerDomain = String(verified?.domain || "").toLowerCase();
  if ((isTestMode() && providerDomain && providerDomain !== "test") || (!isTestMode() && providerDomain === "test")) {
    return { skipped: true, reason: "The previous transfer belongs to a different Paystack mode. No retry was sent." };
  }
  const previousTransferMatches = await transferMatchesExpectedSeller(
    { ...snapshot.sub, payoutTransferReference: previous.payoutTransferReference },
    verified
  );
  if (!previousTransferMatches) {
    return { skipped: true, reason: "The previous transfer recipient, amount, currency or seller account does not match. Manual review is required." };
  }
  const claim = await SubOrder.findOneAndUpdate({
    _id: subOrderId,
    payoutStatus: "eligible",
    disputeLock: { $ne: true },
    payoutTransferStatus: "failed",
    payoutTransferReference: previous.payoutTransferReference,
  }, {
    $set: {
      payoutStatus: "queued",
      payoutTransferStatus: "initiating",
      payoutTransferAttemptedAt: new Date(),
      payoutTransferUpdatedAt: new Date(),
      payoutTransferFailureReason: "",
    },
  }, { new: true });
  if (!claim) return { skipped: true, reason: "Another admin or worker changed this payout. Refresh and retry later." };
  try {
    const result = await initiateSellerTransfer({
      amount: snapshot.amount,
      recipientCode: snapshot.destination.paystackRecipientCode,
      reference: previous.payoutTransferReference,
      reason: `LUMORA seller settlement retry ${String(snapshot.sub._id)}`,
    });
    const status = String(result?.status || "").toLowerCase();
    const responseDomain = String(result?.domain || "").toLowerCase();
    if ((isTestMode() && responseDomain && responseDomain !== "test") || (!isTestMode() && responseDomain === "test")) {
      throw new Error("Paystack retry response came from an unexpected transfer domain.");
    }
    let next = ["success", "successful"].includes(status) ? "success"
      : ["failed", "reversed", "abandoned", "rejected", "blocked"].includes(status) ? "failed"
      : status === "otp" ? "awaiting_approval" : "processing";
    if (next === "success") {
      const check = await verifySellerTransfer(previous.payoutTransferReference);
      const verifiedDomain = String(check?.domain || "").toLowerCase();
      if ((isTestMode() && verifiedDomain && verifiedDomain !== "test") || (!isTestMode() && verifiedDomain === "test")) {
        throw new Error("Paystack retry verification returned an unexpected transfer domain.");
      }
      const matches = ["success", "successful"].includes(String(check?.status || "").toLowerCase()) &&
        await transferMatchesExpectedSeller({ ...snapshot.sub, payoutTransferReference: previous.payoutTransferReference }, check);
      next = matches ? (isTestMode() ? "test_success" : "success") : "needs_review";
    }
    await SubOrder.updateOne({ _id: subOrderId, payoutTransferReference: previous.payoutTransferReference, payoutTransferStatus: "initiating" }, {
      $set: {
        payoutTransferStatus: next,
        payoutTransferUpdatedAt: new Date(),
        ...(next === "success" ? { payoutStatus: "paid", payoutPaidAt: new Date() } : {}),
        ...(next === "test_success" ? { payoutStatus: "test_completed", payoutNote: "Paystack test transfer succeeded. No real money was transferred." } : {}),
        ...(next === "failed" ? { payoutStatus: "eligible", payoutTransferFailureReason: String(result?.reason || "Paystack reported transfer failure.").slice(0, 300) } : {}),
        ...(next === "awaiting_approval" ? { payoutTransferFailureReason: "Paystack requires additional approval." } : {}),
      },
    });
    const { notifyFinance } = require("../utils/financeNotify");
    if (next === "success") await notifyFinance({ subOrderId, stage: "payout_success" });
    else if (next === "test_success") await notifyFinance({ subOrderId, stage: "payout_test_success" });
    else if (next === "failed" || next === "awaiting_approval") await notifyFinance({ subOrderId, stage: "payout_failed", reason: result?.reason || "Transfer needs review." });
    else await notifyFinance({ subOrderId, stage: "payout_processing" });
    return { initiated: true, reference: previous.payoutTransferReference, status: next };
  } catch (error) {
    await SubOrder.updateOne({ _id: subOrderId, payoutTransferReference: previous.payoutTransferReference, payoutTransferStatus: "initiating" }, {
      $set: { payoutTransferStatus: "needs_review", payoutTransferUpdatedAt: new Date(), payoutTransferFailureReason: "Retry response uncertain. Reconcile this same Paystack reference before another retry." },
    });
    return { initiated: false, needsReview: true, reference: previous.payoutTransferReference };
  }
}

async function finalizeSellerPayout(subOrderId, otp) {
  const sub = await SubOrder.findById(subOrderId).select("payoutTransferReference payoutTransferProviderId payoutTransferStatus payoutStatus seller order sellerAmount refundedSellerAmount refundStatus disputeLock").lean();
  if (!sub || sub.payoutTransferStatus !== "awaiting_approval" || !sub.payoutTransferProviderId) return { skipped: true, reason: "This payout is not waiting for an OTP approval." };
  const result = await finalizeSellerTransfer({ transferCode: sub.payoutTransferProviderId, otp });
  const status = String(result?.status || "").toLowerCase();
  let next = ["success", "successful"].includes(status) ? "success" : ["failed", "reversed", "abandoned"].includes(status) ? "failed" : "processing";
  if (next === "success") {
    const verified = await verifySellerTransfer(sub.payoutTransferReference);
    const matches = ["success", "successful"].includes(String(verified?.status || "").toLowerCase()) && await transferMatchesExpectedSeller(sub, verified);
    if (!matches) next = "needs_review";
  }
  const testMode = isTestMode();
  const updated = await SubOrder.findOneAndUpdate({ _id: subOrderId, payoutTransferReference: sub.payoutTransferReference, payoutTransferStatus: "awaiting_approval" }, {
    $set: {
      payoutTransferStatus: next === "success" && testMode ? "test_success" : next,
      payoutStatus: next === "success" ? (testMode ? "test_completed" : "paid") : next === "failed" ? "eligible" : "queued",
      ...(next === "success" && !testMode ? { payoutPaidAt: new Date() } : {}),
      payoutTransferUpdatedAt: new Date(),
      payoutTransferFailureReason: next === "failed" ? String(result?.reason || "Paystack transfer approval failed.").slice(0, 300) : "",
    },
  }, { new: true }).lean();
  if (!updated) return { skipped: true, reason: "Payout status changed while the approval was being completed. Refresh and check the transfer." };
  const { notifyFinance } = require("../utils/financeNotify");
  if (updated.payoutTransferStatus === "success") await notifyFinance({ subOrderId, stage: "payout_success" });
  else if (updated.payoutTransferStatus === "test_success") await notifyFinance({ subOrderId, stage: "payout_test_success" });
  else if (next === "failed") await notifyFinance({ subOrderId, stage: "payout_failed", reason: result?.reason || "Approval failed." });
  return { initiated: true, status: updated.payoutTransferStatus, reference: updated.payoutTransferReference };
}

async function reconcileSellerPayout(subOrderId) {
  const sub = await SubOrder.findById(subOrderId).select("payoutTransferReference payoutTransferStatus payoutStatus seller order sellerAmount refundedSellerAmount refundStatus disputeLock").lean();
  if (!sub?.payoutTransferReference) return { reconciled: false, reason: "No transfer reference exists." };
  if (["success", "test_success", "failed"].includes(sub.payoutTransferStatus)) {
    return { reconciled: true, status: sub.payoutTransferStatus };
  }
  if (!["initiating", "processing", "needs_review", "awaiting_approval"].includes(sub.payoutTransferStatus)) {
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

async function executeSellerPayout({ orderId, subOrderId }) {
  const mode = getPayoutMode();
  if (!subOrderId) return { skipped: true, reason: "A seller sub-order ID is required because one marketplace order can contain multiple sellers." };
  if (orderId) {
    const sub = await SubOrder.findById(subOrderId).select("order").lean();
    if (!sub || String(sub.order) !== String(orderId)) return { skipped: true, reason: "The seller sub-order does not belong to this marketplace order." };
  }
  if (mode === PAYOUT_MODES.STARTER_PIN) return { manualRequired: true, mode, reason: "Paystack Starter businesses cannot use Transfers. Send the seller payment from your approved MoMo or bank channel, then record its transaction reference in the admin dashboard." };
  return initiateEligibleSellerPayout(subOrderId);
}
module.exports = { executeSellerPayout, initiateEligibleSellerPayout, retryFailedSellerPayout, finalizeSellerPayout, reconcileSellerPayout, reconcileSellerPayoutByReference };
