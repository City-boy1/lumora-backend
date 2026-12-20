const mongoose = require("mongoose");
const Incident = require("../models/incident");
const User = require("../models/user");
const Notification = require("../models/notification");
const { sendMail } = require("../utils/mailer");
const { incidentExpiry } = require("../utils/retention");
const OPEN_STATUSES = ["open", "acknowledged", "investigating"];
const emergencyAlertTimes = new Map();
function safeText(value) { return String(value || "").slice(0, 1200).replace(/mongodb(?:\+srv)?:\/\/[^\s]+/gi, "[redacted database connection]").replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]").replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted email]").replace(/(?:\+?233|0)\s?\d(?:[\s-]?\d){8,9}/g, "[redacted phone]").replace(/sk_(?:test|live)_[A-Za-z0-9]+/gi, "[redacted payment key]"); }
const REDACT = /password|token|secret|authorization|cookie|email|phone|address|account.?number|bank.?details|headers|body|payload/i;

function safeDetails(value, depth = 0) {
  if (depth > 3) return "[truncated]";
  if (value == null || typeof value !== "object") return typeof value === "string" ? safeText(value).slice(0, 300) : value;
  if (Array.isArray(value)) return value.slice(0, 15).map((item) => safeDetails(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 25).map(([key, item]) => [key, REDACT.test(key) ? "[redacted]" : safeDetails(item, depth + 1)]));
}
function escapeHtml(value) { return String(value || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function makeFingerprint(input) { return String(input.fingerprint || `${input.source || "system"}:${input.type || "incident"}:${input.title || "unknown"}`).toLowerCase().replace(/[^a-z0-9:_-]/g, "_").slice(0, 180); }

async function notifyAdmins(incident, { skipInApp = false } = {}) {
  if (!skipInApp) try {
    const admins = await User.find({ role: "admin", deletedAt: null }).select("_id").lean();
    if (admins.length) await Notification.insertMany(admins.map(({ _id }) => ({ recipient: _id, title: incident.severity === "critical" ? "Critical system incident" : "System warning", message: `${incident.title}. ${incident.occurrences} occurrence(s). Open System health to investigate.`, type: "system_alert", link: "/dashboard/incidents" })), { ordered: false });
  } catch (error) { console.error("Incident in-app notification failed:", error.message); }

  const recipients = String(process.env.ADMIN_ALERT_EMAIL || "").split(",").map((v) => v.trim()).filter(Boolean);
  if (!recipients.length) { console.warn("Incident email alert skipped: ADMIN_ALERT_EMAIL is not configured."); return; }
  const html = `<div style="font-family:Arial,sans-serif;max-width:600px;color:#111"><h2>${incident.severity.toUpperCase()}: ${escapeHtml(incident.title)}</h2><p>${escapeHtml(incident.description)}</p><p><b>Source:</b> ${escapeHtml(incident.source)}<br/><b>Occurrences:</b> ${incident.occurrences}<br/><b>First seen:</b> ${incident.firstSeenAt.toISOString()}<br/><b>Last seen:</b> ${incident.lastSeenAt.toISOString()}</p><p>Open the Lumora admin dashboard and visit System health to investigate.</p></div>`;
  for (const to of recipients) {
    try { await sendMail({ to, subject: `[Lumora ${incident.severity.toUpperCase()}] ${incident.title}`, html, text: `${incident.title}\n${incident.description}\nOccurrences: ${incident.occurrences}\nSource: ${incident.source}` }); }
    catch (error) { console.error("Incident email alert failed:", error.message); }
  }
}

function notifyEmergency(input, fingerprint) {
  const now = Date.now();
  const last = emergencyAlertTimes.get(fingerprint) || 0;
  if (now - last < 15 * 60 * 1000) return;
  emergencyAlertTimes.set(fingerprint, now);
  if (emergencyAlertTimes.size > 500) emergencyAlertTimes.delete(emergencyAlertTimes.keys().next().value);
  const incident = { severity: input.severity === "critical" ? "critical" : "warning", title: safeText(input.title || "System incident").slice(0, 180), description: safeText(input.description || "").slice(0, 1200), source: input.source || "system", occurrences: 1, firstSeenAt: new Date(), lastSeenAt: new Date() };
  console.error(JSON.stringify({ level: "critical", incident: incident.title, source: incident.source, fingerprint }));
  void notifyAdmins(incident, { skipInApp: true });
}

async function createIncident(input = {}) {
  const fingerprint = makeFingerprint(input);
  if (mongoose.connection.readyState !== 1) {
    notifyEmergency(input, fingerprint);
    return null;
  }
  try {
    const now = new Date();
    const fingerprint = makeFingerprint(input);
    const event = { at: now, message: safeText(input.eventMessage || input.description || input.title || "Incident detected").slice(0, 500), requestId: String(input.requestId || "").slice(0, 100) };
    let incident = await Incident.findOne({ fingerprint });
    let shouldNotify = false;
    if (!incident) {
      try {
        incident = await Incident.create({ fingerprint, type: String(input.type || "system_error").slice(0, 50), title: safeText(input.title || "System incident").slice(0, 180), description: safeText(input.description || ""), severity: input.severity === "critical" ? "critical" : "warning", source: ["api", "database", "jobs", "payments", "security", "system", "monitor"].includes(input.source) ? input.source : "system", details: safeDetails(input.details || {}), firstSeenAt: now, lastSeenAt: now, lastAlertAt: now, events: [event] });
        shouldNotify = true;
      } catch (error) {
        if (error.code !== 11000) throw error;
        incident = await Incident.findOne({ fingerprint });
      }
    }
    if (incident && !shouldNotify) {
      const wasResolved = incident.status === "resolved";
      const shouldAlert = wasResolved || !incident.lastAlertAt || now.getTime() - incident.lastAlertAt.getTime() >= 6 * 60 * 60 * 1000;
      const set = { lastSeenAt: now, title: safeText(input.title || incident.title).slice(0, 180), description: safeText(input.description || incident.description), details: safeDetails(input.details || incident.details || {}), severity: incident.severity === "critical" || input.severity === "critical" ? "critical" : "warning" };
      if (wasResolved) Object.assign(set, { status: "open", resolvedAt: null, resolvedBy: null, expiresAt: null });
      if (shouldAlert) set.lastAlertAt = now;
      incident = await Incident.findOneAndUpdate({ fingerprint }, { $inc: { occurrences: 1 }, $set: set, $push: { events: { $each: [event], $slice: -50 } } }, { returnDocument: "after" });
      if (wasResolved && incident) {
        const { logAudit } = require("../utils/audit");
        await logAudit(null, { action: "incident_reopened", targetType: "incident", targetId: incident._id, targetLabel: incident.title, reason: "A previously resolved condition was detected again.", source: "system", severity: "info" });
      }
      shouldNotify = shouldAlert;
    }
    if (shouldNotify && incident) void notifyAdmins(incident);
    return incident;
  } catch (error) {
    console.error("Could not persist system incident:", safeText(error.message));
    notifyEmergency({ ...input, description: `${input.description || input.title || "Incident detected"}. Incident persistence failed: ${safeText(error.message)}` }, fingerprint);
    return null;
  }
}

async function updateIncidentStatus({ id, status, note = "", adminId }) {
  const now = new Date();
  const set = { status };
  if (status === "acknowledged") { set.acknowledgedAt = now; set.assignedTo = adminId || null; }
  if (status === "investigating") set.assignedTo = adminId || null;
  if (status === "resolved") {
    set.assignedTo = adminId || null;
    set.resolvedAt = now; set.resolvedBy = adminId || null; set.resolutionNote = String(note).trim().slice(0, 1200);
    set.expiresAt = incidentExpiry(now);
  } else { set.resolvedAt = null; set.resolvedBy = null; set.expiresAt = null; if (status === "open") { set.resolutionNote = ""; set.acknowledgedAt = null; set.assignedTo = null; } }
  return Incident.findByIdAndUpdate(id, { $set: set }, { returnDocument: "after", runValidators: true }).populate("resolvedBy", "name").populate("assignedTo", "name");
}
async function resolveIncidentFingerprint(fingerprint, note = "The monitored condition has recovered.") {
  try {
    const now = new Date();
    const updated = await Incident.findOneAndUpdate({ fingerprint, status: { $in: OPEN_STATUSES } }, { $set: { status: "resolved", resolvedAt: now, resolutionNote: note.slice(0, 1200), expiresAt: incidentExpiry(now) } }, { returnDocument: "after" });
    if (updated) {
      const { logAudit } = require("../utils/audit");
      await logAudit(null, { action: "incident_auto_resolved", targetType: "incident", targetId: updated._id, targetLabel: updated.title, reason: note, source: "system", severity: "info" });
    }
    return updated;
  } catch (error) { console.error("Could not close recovered incident:", error.message); return null; }
}
module.exports = { createIncident, updateIncidentStatus, resolveIncidentFingerprint, safeDetails, safeText, OPEN_STATUSES };
