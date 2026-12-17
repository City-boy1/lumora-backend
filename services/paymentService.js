if (typeof recipientCode !== "string" || !/^RCP_[A-Za-z0-9]+$/.test(recipientCode)) {
    throw new Error("A valid Paystack recipient code is required.");
  }
  return requestPaystack(`/transferrecipient/${encodeURIComponent(recipientCode)}`);
}


async function initiateSellerTransfer({ amount, recipientCode, reference, reason }) {
  if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("Transfer amount must be a positive integer in pesewas.");
  if (typeof recipientCode !== "string" || !/^RCP_[A-Za-z0-9]+$/.test(recipientCode)) throw new Error("A valid Paystack recipient code is required.");
  if (typeof reference !== "string" || !/^[a-zA-Z0-9_-]{4,120}/.test(reference)) throw new Error("A valid stable transfer reference is required.");
  return requestPaystack("/transfer", {
    method: "POST",
    body: {
      source: "balance",
      amount,
      recipient: recipientCode,
      reference,
      reason: String(reason || "LUMORA seller settlement").slice(0, 100),
      currency: "GHS",
    },
  });
}

async function finalizeSellerTransfer({ transferCode, otp }) {
  if (typeof transferCode !== "string" || !/^TRF_[A-Za-z0-9]+$/.test(transferCode)) throw new Error("A valid Paystack transfer code is required.");
  if (typeof otp !== "string" || !/^\d{6}$/.test(otp)) throw new Error("Enter the six-digit Paystack transfer approval code.");
  return requestPaystack("/transfer/finalize_transfer", { method: "POST", body: { transfer_code: transferCode, otp } });
}

async function verifySellerTransfer(reference) {
  if (typeof reference !== "string" || !/^[a-zA-Z0-9_-]{4,120}$/.test(reference)) throw new Error("A valid transfer reference is required.");
  return requestPaystack(`/transfer/verify/${encodeURIComponent(reference)}`);
}

async function verifyPayment(reference) {
  if (typeof reference !== "string" || reference.length < 10 || reference.length > 100) {
    throw new Error("Invalid payment reference.");
  }
  return requestPaystack(`/transaction/verify/${encodeURIComponent(reference)}`);
}

function verifyWebhookSignature(rawBody, headers = {}) {
  const signature = headers["paystack-signature"] || headers["x-paystack-signature"];
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!Buffer.isBuffer(rawBody) || !signature || !secret || !/^[a-f0-9]{128}$/i.test(String(signature))) {
    return false;
  }
  const expected = crypto.createHmac("sha512", secret).update(rawBody).digest();
  const received = Buffer.from(String(signature), "hex");
  return received.length === expected.length && crypto.timingSafeEqual(expected, received);
}

module.exports = { createReference, startPayment, verifyPayment, createRefund, retryRefund, getPaystackBalance, listRefundBanks, resolveBankAccount, fetchRefundByReference, fetchRefundById, verifyWebhookSignature, listPayoutProviders, createTransferRecipient, createSellerSubaccount, fetchTransferRecipient, listTransferRecipients, initiateSellerTransfer, finalizeSellerTransfer, verifySellerTransfer };
