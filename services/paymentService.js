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

async function verifyPayment(reference) {
  if (typeof reference !== "string" || reference.length < 10 || reference.length > 100) {
    throw new Error("Invalid payment reference.");
  }
  return requestPaystack(`/transaction/verify/${encodeURIComponent(reference)}`);
}

function verifyWebhookSignature(rawBody, headers = {}) {
  if (!Buffer.isBuffer(rawBody)) return false;

  const modernHeader = headers["paystack-signature"];
  const signingSecret = process.env.PAYSTACK_WEBHOOK_SECRET;

  if (modernHeader && signingSecret) {
    const fields = String(modernHeader).split(",");
    const timestamp = fields.find((part) => part.startsWith("t="))?.slice(2);
    const signatures = fields
      .filter((part) => part.startsWith("v1="))
      .map((part) => part.slice(3).split(":").slice(1).join(":"))
      .filter((value) => /^[a-f0-9]{128}$/i.test(value));

    const seconds = Number(timestamp);
    if (!Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;

    const expected = crypto.createHmac("sha512", signingSecret)
      .update(timestamp)
      .update(".")
      .update(rawBody)
      .digest();

    return signatures.some((signature) => {
      const received = Buffer.from(signature, "hex");
      return received.length === expected.length && crypto.timingSafeEqual(expected, received);
    });
  }

  const legacyHeader = headers["x-paystack-signature"];
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!legacyHeader || !secret || !/^[a-f0-9]{128}$/i.test(String(legacyHeader))) return false;

  const expected = crypto.createHmac("sha512", secret).update(rawBody).digest();
  const received = Buffer.from(String(legacyHeader), "hex");
  return received.length === expected.length && crypto.timingSafeEqual(expected, received);
}

module.exports = { createReference, startPayment, verifyPayment, verifyWebhookSignature };
