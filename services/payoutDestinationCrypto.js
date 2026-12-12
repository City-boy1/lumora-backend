const crypto = require("crypto");

function key() {
  const raw = String(process.env.SELLER_PAYOUT_ENCRYPTION_KEY || "").trim();
  let decoded = null;

  // Accept a 32-byte key as either 64 hexadecimal characters or Base64.
  // Both formats produce the same AES-256 key length; no weak fallback is used.
  if (/^[a-f0-9]{64}$/i.test(raw)) {
    decoded = Buffer.from(raw, "hex");
  } else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(raw)) {
    const base64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    decoded = Buffer.from(base64, "base64");
  }

  if (!decoded || decoded.length !== 32) {
    const error = new Error("Seller payout details are not configured for secure storage. Check the backend encryption-key setting and redeploy.");
    error.statusCode = 503;
    throw error;
  }
  return decoded;
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return [iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")].join(":");
}
function decrypt(value) {
  const parts = String(value || "").split(":");
  if (parts.length !== 3 || !parts.every((part) => /^[a-f0-9]+$/i.test(part))) {
    const error = new Error("Stored payout details could not be read securely.");
    error.statusCode = 503;
    throw error;
  }
  const [ivHex, tagHex, encryptedHex] = parts;
  const iv = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const encrypted = Buffer.from(encryptedHex, "hex");
  if (iv.length !== 12 || tag.length !== 16) {
    const error = new Error("Stored payout details are invalid.");
    error.statusCode = 503;
    throw error;
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}
module.exports = { encrypt, decrypt };
