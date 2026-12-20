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
const { listDisputes, resolveDispute, resolveDisputeSplit } = require("../controllers/adminDisputesController");
const { listAudit } = require("../controllers/auditController");
const { getSystemHealth, listIncidents, updateIncident, sendTestIncidentEmail } = require("../controllers/incidentController");
const { listPaymentOversight, getPaymentDetail, reconcileBuyerPayment, getPayoutReadiness, listSellerPayouts, initiateSellerTransfer, finalizeSellerTransfer, retrySellerTransfer, reconcileSellerTransfer, queueSellerPayout, recordSellerPayoutPaid, initiateOrderRefund, retryOrderRefund, reconcileOrderRefund, recordManualRefundPaid, listRefundBanks } = require("../controllers/adminPaymentsController");
const { listSellerOpenOrders, adminCancelSubOrder } = require("../controllers/adminOrdersController");
const { listDeletionRequests, resolveDeletionRequest } = require("../controllers/adminDeletionsController");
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
router.post("/disputes/:id/split", disputeWriteLimiter, resolveDisputeSplit);

router.get("/sellers/:storeId/orders", listSellerOpenOrders);
router.patch("/sub-orders/:id/cancel", orderCancelLimiter, adminCancelSubOrder);

router.get("/payments", listPaymentOversight);
router.get("/payments/:id", getPaymentDetail);
router.post("/payments/:id/reconcile", disputeWriteLimiter, reconcileBuyerPayment);
router.get("/refund-banks", listRefundBanks);
router.post("/orders/:id/refunds", disputeWriteLimiter, initiateOrderRefund);
router.post("/orders/:id/refunds/:refundReference/reconcile", disputeWriteLimiter, reconcileOrderRefund);
router.post("/orders/:id/refunds/:refundReference/retry", disputeWriteLimiter, retryOrderRefund);
router.patch("/orders/:id/refunds/manual-paid", disputeWriteLimiter, recordManualRefundPaid);
router.get("/payouts/readiness", getPayoutReadiness);
router.get("/payouts", listSellerPayouts);
router.post("/sub-orders/:id/payout/queue", disputeWriteLimiter, queueSellerPayout);
router.patch("/sub-orders/:id/payout/paid", disputeWriteLimiter, recordSellerPayoutPaid);
router.post("/sub-orders/:id/payout/initiate", disputeWriteLimiter, initiateSellerTransfer);
router.post("/sub-orders/:id/payout/finalize", disputeWriteLimiter, finalizeSellerTransfer);
router.post("/sub-orders/:id/payout/retry", disputeWriteLimiter, retrySellerTransfer);
router.post("/sub-orders/:id/payout/reconcile", disputeWriteLimiter, reconcileSellerTransfer);

router.get("/health", getSystemHealth);
router.get("/incidents", listIncidents);
router.post("/incidents/test-email", rateLimit({ windowMs: 30 * 60 * 1000, limit: 2, standardHeaders: "draft-7", legacyHeaders: false, message: { message: "A test email was sent recently. Please wait before trying again." } }), sendTestIncidentEmail);
router.patch("/incidents/:id/status", updateIncident);

router.get("/audit", listAudit);

router.get("/deletion-requests", listDeletionRequests);
router.patch("/deletion-requests/:id", deletionWriteLimiter, resolveDeletionRequest);

module.exports = router;