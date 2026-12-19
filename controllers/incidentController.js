const mongoose = require("mongoose");
const Incident = require("../models/incident");
const { asyncHandler, oneOf, parsePage, requireObjectId } = require("../utils/validate");
const { updateIncidentStatus } = require("../services/incidentService");
const PAGE_SIZE = 20;

exports.getSystemHealth = asyncHandler(async (_req, res) => {
  const dbState = mongoose.connection.readyState;
  let jobs = { enabled: process.env.RUN_JOBS !== "false", running: false, lastStartedAt: null, lastFinishedAt: null, lastSuccessAt: null, failures: {} };
  try { jobs = { ...jobs, ...require("../jobs/orderJobs").getJobHealth() }; } catch (_) { /* job module may not be loaded in tests */ }
  const memory = process.memoryUsage();
  const [openIncidents, criticalIncidents] = await Promise.all([
    Incident.countDocuments({ status: { $in: ["open", "acknowledged", "investigating"] } }),
    Incident.countDocuments({ status: { $in: ["open", "acknowledged", "investigating"] }, severity: "critical" }),
  ]);
  res.json({ status: dbState === 1 && criticalIncidents === 0 ? "operational" : "degraded", checkedAt: new Date(), uptimeSeconds: Math.floor(process.uptime()), database: { connected: dbState === 1, state: ["disconnected", "connected", "connecting", "disconnecting", "uninitialized"][dbState] || "unknown" }, jobs, memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal }, incidents: { open: openIncidents, critical: criticalIncidents }, alerts: { emailConfigured: Boolean(process.env.ADMIN_ALERT_EMAIL && process.env.BREVO_API_KEY && process.env.MAIL_FROM_EMAIL), recipientConfigured: Boolean(process.env.ADMIN_ALERT_EMAIL), inAppEnabled: true } });
});

exports.listIncidents = asyncHandler(async (req, res) => {
  const status = oneOf(req.query.status, ["active", "open", "acknowledged", "investigating", "resolved"], "status");
  const severity = oneOf(req.query.severity, ["warning", "critical"], "severity");
  const page = parsePage(req.query.page);
  const filter = {};
  if (status === "active") filter.status = { $in: ["open", "acknowledged", "investigating"] };
  else if (status) filter.status = status;
  if (severity) filter.severity = severity;
  const [incidents, total] = await Promise.all([
    Incident.find(filter).sort({ status: 1, severity: -1, lastSeenAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).populate("assignedTo", "name").populate("resolvedBy", "name").lean(),
    Incident.countDocuments(filter),
  ]);
  res.json({ incidents, total, page, pageSize: PAGE_SIZE, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) });
});

exports.updateIncident = asyncHandler(async (req, res) => {
  const status = oneOf(req.body.status, ["acknowledged", "investigating", "resolved", "open"], "status");
  if (!status) return res.status(400).json({ message: "Status is required" });
  requireObjectId(req.params.id, "incident id");
  const note = typeof req.body.note === "string" ? req.body.note.trim().slice(0, 1200) : "";
  if (status === "resolved" && note.length < 8) return res.status(400).json({ message: "Add a short resolution note before closing this incident." });
  const incident = await updateIncidentStatus({ id: req.params.id, status, note, adminId: req.user.id });
  if (!incident) return res.status(404).json({ message: "Incident not found" });
  const { logAudit } = require("../utils/audit");
  await logAudit(req, { action: `incident_${status}`, targetType: "incident", targetId: incident._id, targetLabel: incident.title, reason: note, source: "admin", severity: "info" });
  res.json({ incident });
});
