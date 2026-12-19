const test = require("node:test");
const assert = require("node:assert/strict");
const { getAuditRetention, incidentExpiry } = require("../utils/retention");
const AuditLog = require("../models/auditLog");

test("financial, security, admin and warning audit events receive five-year retention", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  for (const input of [{ source: "admin" }, { source: "security" }, { action: "payment_confirmed" }, { severity: "warning" }, { severity: "critical" }]) {
    const result = getAuditRetention({ ...input, now });
    assert.equal(result.retentionClass, "protected_5y");
    assert.equal(result.expiresAt.getTime(), new Date("2031-01-01T00:00:00.000Z").getTime());
  }
});

test("ordinary user activity receives two-year retention", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const result = getAuditRetention({ source: "user", action: "profile_updated", severity: "info", now });
  assert.equal(result.retentionClass, "standard_2y");
  assert.equal(result.expiresAt.getTime(), new Date("2028-01-01T00:00:00.000Z").getTime());
});

test("open incidents have no expiry; resolved incidents expire two years later", () => {
  assert.equal(incidentExpiry(null), null);
  const resolved = new Date("2026-01-01T00:00:00.000Z");
  assert.equal(incidentExpiry(resolved).getTime(), new Date("2028-01-01T00:00:00.000Z").getTime());
});

test("audit records have an automatic TTL index on expiresAt", () => {
  assert.ok(AuditLog.schema.indexes().some(([keys, options]) => keys.expiresAt === 1 && options.expireAfterSeconds === 0));
});
