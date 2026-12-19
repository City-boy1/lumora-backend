require("dotenv").config();

const express = require("express");
const cookieParser = require("cookie-parser");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const mongoose = require("mongoose");
const { randomUUID } = require("crypto");
const AuditLog = require("./models/auditLog");
const Incident = require("./models/incident");
const { createIncident, resolveIncidentFingerprint, safeText } = require("./services/incidentService");

const Auth = require("./routes/auth");
const Product = require("./routes/product");
const Category = require("./routes/category");
const Notification = require("./routes/notification");
const Orders = require("./routes/orders");
const SellerOrders = require("./routes/sellerOrders");
const Cart = require("./routes/cart");
const Wishlist = require("./routes/wishlist");
const Settings = require("./routes/settings");
const User = require("./routes/user");
const Dashboard = require("./routes/dashboard");
const Admin = require("./routes/admin");
const Sellers = require("./routes/sellers");
const Stores = require("./routes/stores");
const ConnectDB = require("./config/dbConfig");
const sanitizeInput = require("./middleware/sanitizeInput");
const { paystackWebhook, transferApproval } = require("./controllers/paymentController");
const { checkStorageEnv } = require("./services/storage");

const app = express();
const isProd = process.env.NODE_ENV === "production";

// ---------- Startup checks: refuse to run with a broken setup ----------
function checkEnv() {
  const fatal = [];
  const access = process.env.ACCESS_TOKEN_SECRET || "";
  const refresh = process.env.REFRESH_TOKEN_SECRET || "";

  if (!access) fatal.push("ACCESS_TOKEN_SECRET is missing");
  if (!refresh) fatal.push("REFRESH_TOKEN_SECRET is missing");
  if (access && access === refresh) fatal.push("ACCESS_TOKEN_SECRET and REFRESH_TOKEN_SECRET must be different");

  if (isProd) {
    if (access && access.length < 32) fatal.push("ACCESS_TOKEN_SECRET must be at least 32 characters");
    if (refresh && refresh.length < 32) fatal.push("REFRESH_TOKEN_SECRET must be at least 32 characters");
    if (!process.env.CLIENT_ORIGIN) fatal.push("CLIENT_ORIGIN is required in production (your website address)");
    if (!process.env.CLIENT_URL) fatal.push("CLIENT_URL is required in production (used in password reset links)");
  } else {
    if (access && access.length < 32) console.warn("Warning: ACCESS_TOKEN_SECRET is shorter than 32 characters.");
    if (refresh && refresh.length < 32) console.warn("Warning: REFRESH_TOKEN_SECRET is shorter than 32 characters.");
  }

  if (fatal.length) {
    console.error("Cannot start:\n - " + fatal.join("\n - "));
    process.exit(1);
  }
}

// ---------- Behind a host or proxy ----------
// Set TRUST_PROXY to the number of proxies in front of the app (1 for most hosts,
// 2 if you also use Cloudflare). Without this every user looks like one IP address.
const proxyHops = Number(process.env.TRUST_PROXY ?? (isProd ? 1 : 0));
if (Number.isInteger(proxyHops) && proxyHops > 0) app.set("trust proxy", proxyHops);

// Correlate requests with server logs and incident records.
app.use((req, res, next) => {
  req.id = String(req.headers["x-request-id"] || randomUUID()).slice(0, 100);
  res.setHeader("X-Request-Id", req.id);
  res.on("finish", () => {
    if (res.statusCode >= 500 && !req._incidentReported) createIncident({ fingerprint: `http:${req.method}:${req.route?.path || req.path}:${res.statusCode}`, type: "http_5xx_response", title: "Backend returned a server error", description: `${req.method} ${req.path} returned HTTP ${res.statusCode}.`, severity: "warning", source: "api", requestId: req.id, details: { method: req.method, path: req.path, status: res.statusCode } });
  });
  next();
});

// Health check for the host. Placed before everything else so it is never rate limited.
app.get("/healthz", (req, res) => {
  const up = mongoose.connection.readyState === 1;
  res.status(up ? 200 : 503).json({ ok: up });
});

// Secure headers. Images are served by the configured durable image provider.
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

// CORS: CLIENT_ORIGIN can hold one address or several separated by commas.
// Requests with no Origin header (server to server, such as a payment webhook) are allowed through;
// browsers always send one.
const allowedOrigins = [
  process.env.CLIENT_ORIGIN || "http://localhost:5173",
  process.env.CLIENT_PREVIEW_ORIGINS || "",
]
  .join(",")
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  })
);

// Paystack signature validation requires the untouched request bytes.
// Financial and account API responses must never be cached by browsers or shared proxies.
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store, private, max-age=0");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

app.post("/api/payments/paystack/webhook", express.raw({ type: "application/json", limit: "100kb" }), paystackWebhook);

app.use(express.json({ limit: "100kb" })); // explicit cap on JSON bodies

const transferApprovalToken = String(process.env.PAYSTACK_TRANSFER_APPROVAL_TOKEN || "").trim();
if (transferApprovalToken.length >= 32 && /^[A-Za-z0-9_-]+$/.test(transferApprovalToken)) {
  app.post(`/api/payments/paystack/transfer-approval/${encodeURIComponent(transferApprovalToken)}`, transferApproval);
}
app.use(cookieParser());

// Flood guard for the whole API (per IP). Generous on purpose: many phones share one IP on
// mobile networks. Real DDoS protection belongs at the host or CDN (e.g. Cloudflare).
app.use(
  "/api",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 3000,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { message: "Too many requests. Please slow down." },
  })
);

// Login and sign-up have their own tight limits inside routes/auth.js. There is deliberately NO
// blanket limit on /api/auth: every signed-in user calls /api/auth/refresh every few minutes.

// Rejects {"$ne":...}-style keys and prototype pollution in body, query and params.
app.use("/api", sanitizeInput);

app.use("/api/auth", Auth);
app.use("/api/products", Product);
app.use("/api/categories", Category);
app.use("/api/orders", Orders);
app.use("/api/seller", SellerOrders);
app.use("/api/cart", Cart);
app.use("/api/wishlist", Wishlist);
app.use("/api/notification", Notification);
app.use("/api/users/me/settings", Settings);
app.use("/api/users/me/deletion-request", require("./routes/deletionRequest"));
app.use("/api/users", User);
app.use("/api/dashboard", Dashboard);
app.use("/api/admin", Admin);
app.use("/api/sellers", Sellers);
app.use("/api/stores", Stores);

// Unknown API paths get a clean 404 instead of an HTML page.
app.use("/api", (req, res) => res.status(404).json({ message: "Not found" }));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ message: "That file is too large." });
    }
    return res.status(400).json({ message: "File upload failed" });
  }

  // Body problems
  if (err?.type === "entity.too.large") return res.status(413).json({ message: "Request is too large" });
  if (err?.type === "entity.parse.failed") return res.status(400).json({ message: "Invalid JSON body" });

  // Errors our own code marked as safe to show (HttpError in utils/validate.js)
  if (err?.expose && err?.status) return res.status(err.status).json({ message: err.message });

  // Database and validation errors: never show raw internals to the client.
  if (err?.name === "CastError") return res.status(400).json({ message: "Invalid request" });
  if (err?.name === "ValidationError") return res.status(400).json({ message: "Some fields are invalid" });
  if (typeof err?.name === "string" && err.name.startsWith("Mongo")) {
    req._incidentReported = true;
    createIncident({ fingerprint: `api:${req.method}:${req.route?.path || req.path}:${err.name}`, type: "database_request_failed", title: "Database request failed", description: safeText(err.message || "MongoDB request failed").slice(0, 500), severity: "critical", source: "database", requestId: req.id, details: { method: req.method, path: req.path, errorName: err.name } });
    console.error(JSON.stringify({ level: "error", requestId: req.id, method: req.method, path: req.path, errorName: err.name, message: safeText(err.message || "MongoDB request failed").slice(0, 500) }));
    return res.status(500).json({ message: "Something went wrong. Please try again.", requestId: req.id });
  }

  if (err) {
    const status = Number(err.status) >= 400 && Number(err.status) < 600 ? Number(err.status) : 400;
    if (status >= 500) {
      req._incidentReported = true;
      const databaseFailure = typeof err?.name === "string" && err.name.startsWith("Mongo");
      createIncident({ fingerprint: `api:${req.method}:${req.route?.path || req.path}:${err.name || "error"}`, type: databaseFailure ? "database_request_failed" : "api_request_failed", title: databaseFailure ? "Database request failed" : "Backend request failed", description: safeText(err.message || "An unexpected server error occurred.").slice(0, 500), severity: databaseFailure ? "critical" : "warning", source: databaseFailure ? "database" : "api", requestId: req.id, details: { method: req.method, path: req.path, status, errorName: err.name || "Error" } });
      console.error(JSON.stringify({ level: "error", requestId: req.id, method: req.method, path: req.path, status, errorName: err.name || "Error", message: safeText(err.message || "Request failed").slice(0, 500) }));
      return res.status(500).json({ message: "Something went wrong. Please try again.", requestId: req.id });
    }
    // Legacy behaviour kept so existing upload filters and controllers keep working.
    // TODO: once every controller is reviewed, make unknown errors a generic 500.
    console.error(err);
    return res.status(400).json({ message: err.message || "Request failed" });
  }

  next();
});

// ---------- Start: connect to the database FIRST, then listen ----------
let server;

async function start() {
  checkEnv();
  checkStorageEnv();

  await ConnectDB();
  // Ensure TTL and query indexes exist. Legacy audit records without expiresAt are preserved.
  await Promise.all([AuditLog.createIndexes(), Incident.createIndexes()]);
  // Make sure we really are connected (works whether or not ConnectDB returns a promise).
  await Promise.race([
    mongoose.connection.asPromise(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Database connection timed out")), 20000)),
  ]);

  const PORT = process.env.PORT || 3000;
  server = app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    require("./jobs/orderJobs").start(); // only after the database is ready
    require("./jobs/monitoringJobs").start();
  });
}

start().catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});

// ---------- Shutdown and crash handling ----------
function shutdown(signal) {
  console.log(`${signal} received, shutting down...`);
  if (!server) return process.exit(0);
  server.close(async () => {
    try { await mongoose.connection.close(); } catch (e) { /* ignore */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref(); // do not hang forever
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

mongoose.connection.on("disconnected", () => {
  if (server) createIncident({ fingerprint: "monitor:database:disconnected", type: "database_unavailable", title: "Database connection unavailable", description: "MongoDB disconnected while the backend was running.", severity: "critical", source: "database" });
});
mongoose.connection.on("connected", () => {
  resolveIncidentFingerprint("monitor:database:disconnected", "MongoDB connection has been restored.");
});

process.on("unhandledRejection", (reason) => {
  const message = safeText(reason?.message || reason || "Unhandled promise rejection").slice(0, 500);
  console.error("Unhandled promise rejection:", message);
  createIncident({ fingerprint: `process:unhandled-rejection:${reason?.name || "promise"}`, type: "unhandled_rejection", title: "Unhandled backend promise rejection", description: message, severity: "critical", source: "system", details: { errorName: reason?.name || "Error" } });
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", safeText(err?.message || "Uncaught exception"));
  // Best-effort persistence; still exit so Render can restart the crashed process.
  Promise.race([
    createIncident({ fingerprint: `process:uncaught:${err?.name || "error"}`, type: "uncaught_exception", title: "Backend process crashed", description: safeText(err?.message || "Uncaught exception").slice(0, 500), severity: "critical", source: "system", details: { errorName: err?.name || "Error" } }),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]).finally(() => process.exit(1));
});