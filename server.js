[stdout cut: the last 4000 of 9481 bytes]
ket limit on /api/auth: every signed-in user calls /api/auth/refresh every few minutes.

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
    console.error(err);
    return res.status(500).json({ message: "Something went wrong. Please try again." });
  }

  if (err) {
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
  // Make sure we really are connected (works whether or not ConnectDB returns a promise).
  await Promise.race([
    mongoose.connection.asPromise(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Database connection timed out")), 20000)),
  ]);

  const PORT = process.env.PORT || 3000;
  server = app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    require("./jobs/orderJobs").start(); // only after the database is ready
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

process.on("unhandledRejection", (reason) => {
  // Logged, not fatal: much of the app does best-effort work (notifications, emails).
  console.error("Unhandled promise rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  process.exit(1); // state is unknown; let the process manager restart it
});