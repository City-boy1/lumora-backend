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
module.exports = { encrypt };
