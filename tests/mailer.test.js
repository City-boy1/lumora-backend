const test = require("node:test");
const assert = require("node:assert/strict");
const { sendMail } = require("../utils/mailer");

test("sendMail sends a transactional message through Brevo and reports acceptance", async () => {
  const oldKey = process.env.BREVO_API_KEY;
  const oldFrom = process.env.MAIL_FROM_EMAIL;
  const oldName = process.env.MAIL_FROM_NAME;
  const oldFetch = global.fetch;
  let request;
  process.env.BREVO_API_KEY = "test-brevo-key";
  process.env.MAIL_FROM_EMAIL = "noreply@example.test";
  process.env.MAIL_FROM_NAME = "LUMORA Test";
  global.fetch = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return { ok: true, status: 201 };
  };
  try {
    assert.equal(await sendMail({
      to: "buyer@example.test",
      subject: "Refund completed",
      text: "Your refund is complete.",
      html: "<p>Your refund is complete.</p>",
    }), true);
    assert.equal(request.url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(request.options.headers["api-key"], "test-brevo-key");
    assert.deepEqual(request.body.to, [{ email: "buyer@example.test" }]);
    assert.equal(request.body.subject, "Refund completed");
  } finally {
    global.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.BREVO_API_KEY; else process.env.BREVO_API_KEY = oldKey;
    if (oldFrom === undefined) delete process.env.MAIL_FROM_EMAIL; else process.env.MAIL_FROM_EMAIL = oldFrom;
    if (oldName === undefined) delete process.env.MAIL_FROM_NAME; else process.env.MAIL_FROM_NAME = oldName;
  }
});

test("sendMail reports a rejected transactional email without throwing", async () => {
  const oldKey = process.env.BREVO_API_KEY;
  const oldFrom = process.env.MAIL_FROM_EMAIL;
  const oldFetch = global.fetch;
  process.env.BREVO_API_KEY = "test-brevo-key";
  process.env.MAIL_FROM_EMAIL = "noreply@example.test";
  global.fetch = async () => ({ ok: false, status: 400, text: async () => "invalid recipient" });
  try {
    assert.equal(await sendMail({ to: "invalid@example.test", subject: "Test", text: "Test", html: "<p>Test</p>" }), false);
  } finally {
    global.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.BREVO_API_KEY; else process.env.BREVO_API_KEY = oldKey;
    if (oldFrom === undefined) delete process.env.MAIL_FROM_EMAIL; else process.env.MAIL_FROM_EMAIL = oldFrom;
  }
});
