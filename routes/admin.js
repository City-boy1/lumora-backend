const express = require("express");
const router = express.Router();
const { rateLimit } = require("express-rate-limit");

const { verifyAccessToken, allowedRoles } = require("../middleware/authMiddleware");
const uploadCategoryImage = require("../middleware/uploadCategoryImage");
const {
  getProductsForReview,
  approveProduct,
  rejectProduct,
  getCategoriesAdmin,
  createCategory,
  updateCategory,
  deleteCategory,
} = require("../controllers/adminController");
const { listSellers, suspendSeller, reinstateSeller } = require("../controllers/sellerAdminController");
const { listDisputes, resolveDispute } = require("../controllers/adminDisputesController");
const { listAudit } = require("../controllers/auditController");
const { listPaymentOversight, getPaymentDetail, listSellerPayouts, queueSellerPayout, recordSellerPayoutPaid, returnSellerPayoutToEligible, initiateOrderRefund, retryOrderRefund, listRefundBanks, reconcileSellerTransfer, getPayoutReadiness, retrySellerTransfer, initiateSellerTransfer } = require("../controllers/adminPaymentsController");
const { listSellerOpenOrders, adminCancelSubOrder } = require("../controllers/adminOrdersController");
const { listDeletionRequests, resolveDeletionRequest } = require("../controllers/adminDeletionsController");
const { listPayoutDestinationsForReview, reviewPayoutDestination, reconcilePayoutRecipient } = require("../controllers/adminPayoutDestinationsController");
const { listUsers, getUserDetail } = require("../controllers/adminUsersController");

// Everything under /api/admin is admin-only.
router.use(verifyAccessToken, allowedRoles("admin"));

// Brake on sensitive writes (suspend / reinstate): 30 per 5 minutes per IP.
const sellerWriteLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Too many actions. Please wait a few minutes." },
});

// Brake on resolving disputes: 60 per 5 minutes per IP.
const disputeWriteLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Too many actions. Please wait a few minutes." },
});

const orderCancelLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Too many actions. Please wait a few minutes." },
});

const deletionWriteLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Too many actions. Please wait a few minutes." },
});

router.get("/products", getProductsForReview);
router.patch("/products/:id/approve", approveProduct);
router.patch("/products/:id/reject", rejectProduct);

router.get("/categories", getCategoriesAdmin);
router.post("/categories", uploadCategoryImage, createCategory);
router.put("/categories/:id", uploadCategoryImage, updateCategory);
router.delete("/categories/:id", deleteCategory);

router.get("/users", listUsers);
router.get("/users/:id", getUserDetail);

router.get("/sellers", listSellers);
router.patch("/sellers/:storeId/suspend", sellerWriteLimiter, suspendSeller);
router.patch("/sellers/:storeId/reinstate", sellerWriteLimiter, reinstateSeller);

router.get("/disputes", listDisputes);
router.patch("/disputes/:id", disputeWriteLimiter, resolveDispute);

router.get("/sellers/:storeId/orders", listSellerOpenOrders);
router.patch("/sub-orders/:id/cancel", orderCancelLimiter, adminCancelSubOrder);

router.get("/payments", listPaymentOversight);
router.get("/payments/:id", getPaymentDetail);
router.get("/refund-banks", listRefundBanks);
router.post("/orders/:id/refunds", disputeWriteLimiter, initiateOrderRefund);
router.post("/orders/:id/refunds/:refundReference/retry", disputeWriteLimiter, retryOrderRefund);
router.get("/payout-destinations", listPayoutDestinationsForReview);
router.patch("/payout-destinations/:id/review", disputeWriteLimiter, reviewPayoutDestination);
router.post("/payout-destinations/:id/reconcile-recipient", disputeWriteLimiter, reconcilePayoutRecipient);
router.get("/payouts", listSellerPayouts);
router.get("/payout-readiness", getPayoutReadiness);
router.post("/sub-orders/:id/payout/initiate", disputeWriteLimiter, initiateSellerTransfer);
router.post("/sub-orders/:id/payout/reconcile", disputeWriteLimiter, reconcileSellerTransfer);
router.post("/sub-orders/:id/payout/retry", disputeWriteLimiter, retrySellerTransfer);
router.patch("/sub-orders/:id/payout/queue", disputeWriteLimiter, queueSellerPayout);
router.patch("/sub-orders/:id/payout/paid", disputeWriteLimiter, recordSellerPayoutPaid);
router.patch("/sub-orders/:id/payout/return-to-eligible", disputeWriteLimiter, returnSellerPayoutToEligible);

router.get("/audit", listAudit);

router.get("/deletion-requests", listDeletionRequests);
router.patch("/deletion-requests/:id", deletionWriteLimiter, resolveDeletionRequest);

module.exports = router;