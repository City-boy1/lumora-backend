const mongoose = require("mongoose");
const Incident = require("../models/incident");
const { asyncHandler, oneOf, parsePage, requireObjectId } = require("../utils/validate");
const { updateIncidentStatus } = require("../services/incidentService");
const { sendMail } = require("../utils/mailer");
const PAGE_SIZE = 20;

exports.getSystemHealth = asyncHandler(async (_req, res) => {
  const dbState = mongoose.connection.readyState;
  let jobs = { enabled: process.env.RUN_JOBS !== "false", running: false, lastStartedAt: null, lastFinishedAt: null, lastSuccessAt: null };
  try { jobs = { ...jobs, ...require("../jobs/orderJobs").getJobHealth() }; } catch (_) { /* job module may not be loaded in tests */ }
  const criticalIncident = dbState === 1
    ? await Incident.exists({ status: { $in: ["open", "acknowledged", "investigating"] }, severity: "critical" })
    : null;
  res.json({
    status: dbState === 1 && !criticalIncident ? "operational" : "degraded",
    checkedAt: new Date(),
    database: { connected: dbState === 1, state: ["disconnected", "connected", "connecting", "disconnecting", "uninitialized"][dbState] || "unknown" },
    jobs: { enabled: jobs.enabled, running: jobs.running, lastSuccessAt: jobs.lastSuccessAt },
  });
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
    Incident.find(filter).sort({ status: 1, severity: -1, lastSeenAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).populate("assignedTo", "name").lean(),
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


exports.sendTestIncidentEmail = asyncHandler(async (_req, res) => {
  const recipients = String(process.env.ADMIN_ALERT_EMAIL || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!recipients.length) return res.status(503).json({ message: "ADMIN_ALERT_EMAIL is not configured." });
  let accepted = 0;
  for (const to of recipients) {
    const sent = await sendMail({
      to,
      subject: "[Lumora] Incident email test",
      text: "This is a test of Lumora system incident email alerts. If you received this message, the configured email delivery path is working.",
      html: "<div><h2>Lumora incident email test</h2><p>This is a test of your system incident email alerts.</p><p>If you received this message, the configured email delivery path is working.</p></div>",
    });
    if (sent) accepted += 1;
  }
  if (accepted !== recipients.length) return res.status(502).json({ message: "Brevo accepted " + accepted + " of " + recipients.length + " test email(s). Check the backend logs for delivery errors.", accepted, total: recipients.length });
  return res.json({ message: "Brevo accepted the test email. Check the configured inbox and spam folder.", accepted, total: recipients.length });
});
