const test = require("node:test");
const assert = require("node:assert/strict");
const { AUDIT_AREAS, safeMeta } = require("../utils/audit");
test("audit metadata redacts secrets and personal contact/payment details", () => {
 const clean = safeMeta({ amount: 20, phone: "0240000000", accessToken: "secret", accountNumber: "123", nested: { status: "paid", email: "buyer@example.com" } });
 assert.equal(clean.amount, 20); assert.equal(clean.phone, "[redacted]"); assert.equal(clean.accessToken, "[redacted]"); assert.equal(clean.accountNumber, "[redacted]"); assert.equal(clean.nested.status, "paid"); assert.equal(clean.nested.email, "[redacted]");
 assert.equal(safeMeta({ happenedAt: new Date("2026-12-19T00:00:00Z") }).happenedAt, "2026-12-19T00:00:00.000Z");
});
test("audit metadata is bounded against oversized or deeply nested values", () => {
 const clean = safeMeta({ note: "x".repeat(800), nested: { a: { b: { c: { d: { e: "deep" } } } } } });
 assert.equal(clean.note.length, 500); assert.equal(clean.nested.a.b.c.d, "[truncated]");
});
test("audit areas include security, order, product, store and finance events", () => {
 for (const area of ["security","orders","products","stores","finance","disputes","sellers","accounts"]) assert.ok(Array.isArray(AUDIT_AREAS[area]));
 assert.ok(AUDIT_AREAS.security.includes("login_failed")); assert.ok(AUDIT_AREAS.finance.includes("payment_confirmed")); assert.ok(AUDIT_AREAS.orders.includes("buyer_order_received"));
});
