const crypto = require("crypto");

const API_BASE = "https://api.paystack.co";

function requireSecret() {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret || !/^sk_(test|live)_/.test(secret)) {
    const error = new Error("Paystack is not configured. Add PAYSTACK_SECRET_KEY on the backend.");
    error.code = "PAYSTACK_NOT_CONFIGURED";
    throw error;
  }
  return secret;
}

function createReference(orderId) {
  return `LUM-${String(orderId).replace(/[^a-zA-Z0-9]/g, "")}-${crypto.randomBytes(6).toString("hex")}`;
}

async function requestPaystack(path, { method = "GET", body } = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${requireSecret()}`,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000),
  });

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Paystack returned an unreadable response.");
  }

  if (!response.ok || payload?.status !== true) {
    const error = new Error(payload?.message || "Paystack could not process this payment.");
    error.code = "PAYSTACK_API_ERROR";
    error.statusCode = response.status;
    throw error;
  }
  return payload.data;
}

async function startPayment({ reference, amount, email, callbackUrl, method = "card" }) {
  const amountMinor = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1) {
    throw new Error("Invalid payment amount.");
  }
  if (!email) throw new Error("A valid buyer email is required for Paystack.");

  const data = await requestPaystack("/transaction/initialize", {
    method: "POST",
    body: {
      email,
      amount: String(amountMinor),
      currency: "GHS",
      reference,
      callback_url: callbackUrl,
      channels: [method === "mobile_money" ? "mobile_money" : "card"],
      metadata: { orderReference: reference },
    },
  });

  if (!data.authorization_url || !data.reference) {
    throw new Error("Paystack did not return the checkout details.");
  }

  return {
    provider: "paystack",
    status: "pending",
    reference: data.reference,
    amount: Number(amount),
    currency: "GHS",
    authorizationUrl: data.authorization_url,
    accessCode: data.access_code || "",
    paidAt: null,
  };
}

async function createRefund({ transaction, amount, reference, customerNote = "", merchantNote = "" }) {
  if (!transaction || typeof transaction !== "string") throw new Error("A valid Paystack transaction reference is required.");
  if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("Refund amount must be a positive integer in pesewas.");
  return requestPaystack("/refund", {
    method: "POST",
    body: {
      transaction,
      amount,
      reference,
      currency: "GHS",
      customer_note: customerNote.slice(0, 250),
      merchant_note: merchantNote.slice(0, 250),
    },
  });
}

async function fetchRefundByReference(reference) {
  if (!reference || typeof reference !== "string") return null;
  const data = await requestPaystack(`/refund?reference=${encodeURIComponent(reference)}&perPage=10`);
  if (!Array.isArray(data)) return null;
  // The API applies the exact reference query filter, although the returned object may omit that field.
  return data.find((refund) => refund.reference === reference) || null;
}

async function fetchRefundsForTransaction(transactionReference) {
  if (typeof transactionReference !== "string" || !transactionReference.trim()) return [];
  const data = await requestPaystack(`/refund?reference=${encodeURIComponent(transactionReference)}&perPage=100`);
  return Array.isArray(data) ? data : [];
}
async function fetchRefundById(refundId) {
  if (!Number.isSafeInteger(Number(refundId)) || Number(refundId) < 1) return null;
  return requestPaystack(`/refund/${encodeURIComponent(refundId)}`);
}

async function getPaystackBalance() {
  const data = await requestPaystack("/balance");
  return Array.isArray(data) ? data.map((item) => ({ currency: item.currency, balance: Number(item.balance || 0) / 100 })) : [];
}

async function listRefundBanks() {
  const data = await requestPaystack("/bank?country=ghana&currency=GHS&perPage=100");
  return (Array.isArray(data) ? data : []).filter((bank) => bank.active !== false && bank.is_deleted !== true)
    .map((bank) => ({ name: bank.name, id: bank.id, code: bank.code }))
    .filter((bank) => bank.name && bank.id != null);
}

async function resolveBankAccount({ accountNumber, bankCode }) {
  if (!/^\d{6,20}$/.test(String(accountNumber)) || !/^\d{1,10}$/.test(String(bankCode))) {
    throw new Error("A valid account number and bank code are required.");
  }
  const data = await requestPaystack(`/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`);
  if (!data?.account_name || !data?.account_number) throw new Error("Paystack could not resolve this bank account.");
  return { accountName: String(data.account_name), accountNumber: String(data.account_number) };
}

async function retryRefund({ refundId, currency, accountNumber, bankId }) {
  if (!Number.isSafeInteger(Number(refundId)) || Number(refundId) < 1) throw new Error("A valid Paystack refund ID is required.");
  if (!currency || !accountNumber || !bankId) throw new Error("Refund bank details are incomplete.");
  return requestPaystack(`/refund/retry_with_customer_details/${encodeURIComponent(refundId)}`, {
    method: "POST",
    body: { refund_account_details: { currency, account_number: accountNumber, bank_id: String(bankId) } },
  });
}


async function listPayoutProviders({ method }) {
  const type = method === "mobile_money" ? "mobile_money" : "ghipss";
  const data = await requestPaystack(`/bank?currency=GHS${type ? `&type=${type}` : ""}&perPage=200`);
  return (Array.isArray(data) ? data : [])
    .filter((item) => item.active !== false && item.is_deleted !== true && !/bank of ghana/i.test(item.name || ""))
    .map((item) => ({ name: String(item.name || ""), code: String(item.code || ""), type }))
    .filter((item) => item.name && item.code);
}

async function createSellerSubaccount({ businessName, accountNumber, bankCode, percentageCharge = 15, email = "", contactName = "", phone = "", metadata = {} }) {
  if (!businessName || !/^\d{6,20}$/.test(String(accountNumber)) || !/^\d{1,10}$/.test(String(bankCode))) {
    throw new Error("A verified Ghana bank account is required to create a seller subaccount.");
  }
  const charge = Number(percentageCharge);
  if (!Number.isFinite(charge) || charge < 0 || charge > 100) throw new Error("Subaccount commission must be between 0 and 100 percent.");
  const data = await requestPaystack("/subaccount", {
    method: "POST",
    body: {
      business_name: String(businessName).slice(0, 100),
      settlement_bank: String(bankCode),
      account_number: String(accountNumber),
      percentage_charge: charge,
      description: "LUMORA seller subaccount; not attached to escrow checkout",
      ...(email ? { primary_contact_email: String(email).slice(0, 100) } : {}),
      ...(contactName ? { primary_contact_name: String(contactName).slice(0, 100) } : {}),
      ...(phone ? { primary_contact_phone: String(phone).slice(0, 30) } : {}),
      metadata,
    },
  });
  if (!data?.subaccount_code) throw new Error("Paystack did not return a seller subaccount code.");
  return { subaccountCode: String(data.subaccount_code), subaccountId: data.id != null ? String(data.id) : "", accountName: String(data.account_name || ""), active: data.active !== false };
}

async function createTransferRecipient({ type, name, accountNumber, bankCode, metadata = {} }) {
  if (!["ghipss", "mobile_money"].includes(type)) throw new Error("Unsupported Ghana payout recipient type.");
  if (!name || !accountNumber || !bankCode) throw new Error("Recipient details are incomplete.");
  const data = await requestPaystack("/transferrecipient", {
    method: "POST",
    body: {
      type,
      name: String(name).slice(0, 100),
      account_number: String(accountNumber),
      bank_code: String(bankCode),
      currency: "GHS",
      description: "LUMORA seller settlement destination",
      metadata,
    },
  });
  if (!data?.recipient_code || data.active === false || data.is_deleted === true) {
    throw new Error("Paystack did not return an active transfer recipient.");
  }
  return {
    recipientCode: String(data.recipient_code),
    recipientId: data.id != null ? String(data.id) : "",
    recipientName: String(data.name || name),
    active: data.active === true,
    type: data.type,
  };
}


async function fetchTransferRecipient(recipientCode) {
  if (typeof recipientCode !== "string" || !/^RCP_[A-Za-z0-9]+$/.test(recipientCode)) throw new Error("A valid Paystack recipient code is required.");
  return requestPaystack(`/transferrecipient/${encodeURIComponent(recipientCode)}`);
}

async function listTransferRecipients({ page = 1, perPage = 100 } = {}) {
  const safePage = Math.max(1, Math.min(10, Number(page) || 1));
  const safePerPage = Math.max(1, Math.min(100, Number(perPage) || 100));
  const data = await requestPaystack(`/transferrecipient?perPage=${safePerPage}&page=${safePage}`);
  return {
    recipients: Array.isArray(data) ? data : [],
    meta: data?.meta || null,
  };
}

async function fetchTransferRecipient(recipientCode) {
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
