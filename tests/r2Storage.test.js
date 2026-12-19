const test = require("node:test");
const assert = require("node:assert/strict");
const { S3Client } = require("@aws-sdk/client-s3");

const envKeys = ["STORAGE_DRIVER", "NODE_ENV", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "R2_PUBLIC_URL"];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
for (const [key, value] of Object.entries({
  STORAGE_DRIVER: "r2",
  NODE_ENV: "production",
  R2_ACCOUNT_ID: "test-account",
  R2_ACCESS_KEY_ID: "test-access",
  R2_SECRET_ACCESS_KEY: "test-secret",
  R2_BUCKET: "lumora-test-bucket",
  R2_PUBLIC_URL: "https://images.example.test",
})) process.env[key] = value;

delete require.cache[require.resolve("../services/storage")];
const storage = require("../services/storage");
const originalSend = S3Client.prototype.send;
const sent = [];
S3Client.prototype.send = async function (command) {
  sent.push(command);
  return {};
};

test("R2 stores public URLs with immutable cache headers", async () => {
  const url = await storage.saveFile({
    folder: "avatars",
    name: "0123456789abcdef0123456789abcdef",
    buffer: Buffer.from("image bytes"),
    type: "webp",
  });
  assert.equal(url, "https://images.example.test/uploads/avatars/0123456789abcdef0123456789abcdef.webp");
  assert.equal(sent[0].input.Bucket, "lumora-test-bucket");
  assert.equal(sent[0].input.Key, "uploads/avatars/0123456789abcdef0123456789abcdef.webp");
  assert.equal(sent[0].input.ContentType, "image/webp");
  assert.match(sent[0].input.CacheControl, /immutable/);
});

test("R2 public URL deletion resolves the exact saved object key", async () => {
  await storage.deleteFile("https://images.example.test/uploads/products/abcdef0123456789abcdef0123456789.png");
  const command = sent.at(-1);
  assert.equal(command.input.Bucket, "lumora-test-bucket");
  assert.equal(command.input.Key, "uploads/products/abcdef0123456789abcdef0123456789.png");
});

test("R2 deletion ignores URLs outside the configured public origin and key format", async () => {
  const before = sent.length;
  await storage.deleteFile("https://attacker.example/uploads/products/abcdef0123456789abcdef0123456789.png");
  await storage.deleteFile("https://images.example.test/uploads/../secrets.txt");
  assert.equal(sent.length, before);
});

test.after(() => {
  S3Client.prototype.send = originalSend;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete require.cache[require.resolve("../services/storage")];
});
