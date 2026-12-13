const PAYOUT_MODES = Object.freeze({ STARTER_PIN: "STARTER_PIN", REGISTERED_AUTO: "REGISTERED_AUTO" });
function getPayoutMode() {
  const mode = String(process.env.PAYOUT_MODE || PAYOUT_MODES.STARTER_PIN).trim().toUpperCase();
  if (!Object.values(PAYOUT_MODES).includes(mode)) {
    const error = new Error("PAYOUT_MODE must be STARTER_PIN or REGISTERED_AUTO.");
    error.code = "INVALID_PAYOUT_MODE";
    throw error;
  }
  return mode;
}
module.exports = { PAYOUT_MODES, getPayoutMode };
