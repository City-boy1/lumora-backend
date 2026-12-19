const AuditLog = require("../models/auditLog");
const { AUDIT_AREAS } = require("../utils/audit");
const { asyncHandler, oneOf, parsePage } = require("../utils/validate");
const PAGE_SIZE = 30;
exports.listAudit = asyncHandler(async (req, res) => {
  const area = oneOf(req.query.area, Object.keys(AUDIT_AREAS), "area");
  const source = oneOf(req.query.source, ["admin", "user", "system", "security"], "source");
  const severity = oneOf(req.query.severity, ["info", "warning", "critical"], "severity");
  const page = parsePage(req.query.page);
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  const filter = {};
  if (area) filter.action = { $in: AUDIT_AREAS[area] };
  if (source === "admin") {
    // Legacy entries predate the source field; they all had an authenticated actor.
    filter.source = { $in: ["admin", null] };
    filter.actor = { $ne: null };
  } else if (source) filter.source = source;
  if (severity === "info") filter.severity = { $in: ["info", null] };
  else if (severity) filter.severity = severity;
  if (q) {
    // Match action names written with spaces as well as text in actor, target and reason fields.
    if (/^[a-f\\d]{24}$/i.test(q)) filter.targetId = q;
    else {
      const actionQuery = q.toLowerCase().replace(/[\\s-]+/g, "_");
      filter.$or = [{ action: actionQuery }, { $text: { $search: q } }];
    }
  }
  if (req.query.from || req.query.to) {
    const createdAt = {};
    if (req.query.from) { const from = new Date(req.query.from); if (Number.isNaN(from.getTime())) return res.status(400).json({ message: "Invalid start date" }); createdAt.$gte = from; }
    if (req.query.to) { const to = new Date(req.query.to); if (Number.isNaN(to.getTime())) return res.status(400).json({ message: "Invalid end date" }); to.setHours(23,59,59,999); createdAt.$lte = to; }
    filter.createdAt = createdAt;
  }
  const [rows,total] = await Promise.all([
    AuditLog.find(filter).sort({createdAt:-1,_id:-1}).skip((page-1)*PAGE_SIZE).limit(PAGE_SIZE).lean(),
    AuditLog.countDocuments(filter),
  ]);
  res.json({ entries: rows.map(r => ({
    _id:r._id, createdAt:r.createdAt,
    actor:{name:r.actorName||"System",role:r.actorRole||(r.actor?"admin":"system")},
    source:r.source||(r.actor?"admin":"system"),severity:r.severity||"info",requestId:r.requestId||"",
    action:r.action,targetType:r.targetType,targetId:r.targetId,targetLabel:r.targetLabel,reason:r.reason,meta:r.meta||{},
  })), total, pages:Math.max(1,Math.ceil(total/PAGE_SIZE)), page, pageSize:PAGE_SIZE });
});
