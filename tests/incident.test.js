const test = require("node:test");
const assert = require("node:assert/strict");
const Incident = require("../models/incident");
const Notification = require("../models/notification");
const { safeDetails, safeText } = require("../services/incidentService");

test("incident collection has deduplication and expiry indexes", () => {
  const indexes = Incident.schema.indexes();
  assert.ok(indexes.some(([keys, options]) => keys.fingerprint === 1 && options.unique));
  assert.ok(indexes.some(([keys, options]) => keys.expiresAt === 1 && options.expireAfterSeconds === 0));
});

test("incident details redact secrets and personal contact fields", () => {
  const safe = safeDetails({ requestId: "req-1", password: "secret", email: "person@example.com", nested: { accessToken: "abc", orderId: "order-1" } });
  assert.equal(safe.password, "[redacted]");
  assert.equal(safe.email, "[redacted]");
  assert.equal(safe.nested.accessToken, "[redacted]");
  assert.equal(safe.nested.orderId, "order-1");
});

test("incident text redacts connection strings, payment keys, emails and phone numbers", () => {
  const text = safeText("mongodb+srv://user:pass@cluster/db person@example.com 0241234567 sk_live_abcdef");
  assert.doesNotMatch(text, /user:pass|person@example.com|0241234567|sk_live_abcdef/);
  assert.match(text, /redacted database connection/);
  assert.match(text, /redacted email/);
  assert.match(text, /redacted phone/);
  assert.match(text, /redacted payment key/);
});

test("system alert notifications are accepted by the notification schema", () => {
  assert.ok(Notification.schema.path("type").enumValues.includes("system_alert"));
});
