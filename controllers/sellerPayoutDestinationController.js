const SellerPayoutDestination = require("../models/sellerPayoutDestination");
const { encrypt } = require("../services/payoutDestinationCrypto");

const clean = (value, max = 100) => typeof value === "string" ? value.trim().slice(0, max) : "";
const mask = (doc) => ({
  method: doc.method,
  providerName: doc.providerName,
  accountLast4: doc.accountLast4,
  status: doc.status,
  updatedAt: doc.updatedAt,
});

exports.getMyPayoutDestination = async (req, res) => {
  const destination = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("-accountNameEncrypted -accountNumberEncrypted").lean();
  res.json({ destination: destination ? mask(destination) : null });
};

exports.saveMyPayoutDestination = async (req, res) => {
  const method = clean(req.body?.method, 20);
  const providerName = clean(req.body?.providerName, 100);
  const accountName = clean(req.body?.accountName, 100);
  const accountNumber = clean(req.body?.accountNumber, 30).replace(/[\\s-]/g, "");
  if (!["bank", "mobile_money"].includes(method)) return res.status(400).json({ message: "Choose bank or Mobile Money." });
  if (providerName.length < 2 || accountName.length < 2) return res.status(400).json({ message: "Enter the provider and account holder name." });
  if (method === "bank" && !/^\\d{6,20}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid bank account number." });
  if (method === "mobile_money" && !/^\\+?\\d{9,15}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid Mobile Money number, including country code where needed." });

  try {
    const payload = {
      method, providerName, accountNameEncrypted: encrypt(accountName),
      accountNumberEncrypted: encrypt(accountNumber),
      accountLast4: accountNumber.slice(-4),
      status: "pending_verification", updatedBySellerAt: new Date(),
    };
    const destination = await SellerPayoutDestination.findOneAndUpdate(
      { seller: req.user.id },
      { $set: payload, $setOnInsert: { seller: req.user.id } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    ).select("-accountNameEncrypted -accountNumberEncrypted").lean();
    res.json({ message: "Payout destination saved securely. It is pending verification and cannot yet be used for a payout.", destination: mask(destination) });
  } catch (error) {
    if (error.statusCode === 503) return res.status(503).json({ message: error.message });
    throw error;
  }
};

exports.deleteMyPayoutDestination = async (req, res) => {
  await SellerPayoutDestination.deleteOne({ seller: req.user.id, status: { $ne: "verified" } });
  const remaining = await SellerPayoutDestination.findOne({ seller: req.user.id }).select("status").lean();
  if (remaining) return res.status(409).json({ message: "A verified payout destination must be reviewed by support before it can be removed." });
  res.json({ message: "Payout destination removed." });
};
