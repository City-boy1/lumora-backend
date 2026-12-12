const crypto = require("crypto");

function key() {
  const raw = process.env.SELLER_PAYOUT_ENCRYPTION_KEY;
  if (!raw || !/^[a-f0-9]{64}$/i.test(raw)) {
    const error = new Error("Seller payout details are not configured for secure storage.");
    error.statusCode = 503;
    throw error;
  }
  return Buffer.from(raw, "hex");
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
