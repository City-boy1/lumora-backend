const test = require("node:test");
const assert = require("node:assert/strict");
const { CHECK_MS } = require("../jobs/monitoringJobs");

test("background consistency checks run at a low-frequency interval", () => {
  assert.equal(CHECK_MS, 15 * 60 * 1000);
});
