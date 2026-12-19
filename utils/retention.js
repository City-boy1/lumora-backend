function addCalendarYears(value, years) {
  const date = new Date(value);
  date.setUTCFullYear(date.getUTCFullYear() + years);
  return date;
}
function getAuditRetention({ source = "system", severity = "info", action = "", now = new Date() } = {}) {
  const protectedEvent = /payment|refund|payout|settlement|transfer|dispute|security|login|password|suspend|deletion|admin/i.test(`${action} ${source}`);
  const years = severity === "critical" || severity === "warning" || source === "security" || source === "admin" || protectedEvent ? 5 : 2;
  return { retentionClass: years === 5 ? "protected_5y" : "standard_2y", expiresAt: addCalendarYears(now, years) };
}
function incidentExpiry(resolvedAt, years = 2) { return resolvedAt ? addCalendarYears(resolvedAt, years) : null; }
module.exports = { addCalendarYears, getAuditRetention, incidentExpiry };
