const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();

const { getMyProfile, updateMyProfile } = require("../controllers/userController");
const payoutDestination = require("../controllers/sellerPayoutDestinationController");
const { verifyAccessToken, allowedRoles } = require("../middleware/authMiddleware");
const { uploadAvatar } = require("../middleware/uploadAvatar");

const saveLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user.id),
  message: { message: "Too many profile updates. Try again later." },
});

router.use(verifyAccessToken);

router.get("/me", getMyProfile);
router.patch("/me", saveLimiter, uploadAvatar, updateMyProfile);
router.get("/me/payout-providers", allowedRoles("seller"), saveLimiter, payoutDestination.listMyPayoutProviders);
router.get("/me/payout-destination", allowedRoles("seller"), payoutDestination.getMyPayoutDestination);
router.put("/me/payout-destination", allowedRoles("seller"), saveLimiter, payoutDestination.saveMyPayoutDestination);
router.post("/me/payout-destination/verify", allowedRoles("seller"), saveLimiter, payoutDestination.verifyMyPayoutDestination);
router.post("/me/payout-destination/register-mobile-money", allowedRoles("seller"), saveLimiter, payoutDestination.registerMyMobileMoneyRecipient);
router.post("/me/payout-destination/confirm", allowedRoles("seller"), saveLimiter, payoutDestination.confirmMyPayoutDestination);
router.delete("/me/payout-destination", allowedRoles("seller"), saveLimiter, payoutDestination.deleteMyPayoutDestination);

module.exports = router;