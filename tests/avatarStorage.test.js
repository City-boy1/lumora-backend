const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const keys = ["STORAGE_DRIVER", "CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"];
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const originalFetch = global.fetch;

function loadAvatarStorage() {
  process.env.STORAGE_DRIVER = "cloudinary";
  process.env.CLOUDINARY_CLOUD_NAME = "avatar-test-cloud";
  process.env.CLOUDINARY_API_KEY = "test-api-key";
  process.env.CLOUDINARY_API_SECRET = "test-api-secret";
  delete require.cache[require.resolve("../services/storage")];
  delete require.cache[require.resolve("../middleware/uploadAvatar")];
  return require("../middleware/uploadAvatar");
}

test("avatar uploads use durable Cloudinary storage without creating local files", async () => {
  const { saveAvatarFile } = loadAvatarStorage();
  const uploadsDir = path.join(__dirname, "..", "uploads");
  const existedBefore = fs.existsSync(uploadsDir);
  global.fetch = async (_url, options) => {
    const form = options.body;
    const publicId = form.get("public_id");
    return { ok: true, json: async () => ({
      secure_url: `https://res.cloudinary.com/avatar-test-cloud/image/upload/v123/${publicId}.png`,
      public_id: `lumora/avatars/${publicId}`,
    }) };
  };
  try {
    const url = await saveAvatarFile({ file: { buffer: Buffer.from("avatar bytes") }, avatarType: "png" });
    assert.match(url, /^https:\/\/res\.cloudinary\.com\/avatar-test-cloud\/image\/upload\//);
    assert.equal(fs.existsSync(uploadsDir), existedBefore);
  } finally { global.fetch = originalFetch; }
});

test("local filesystem storage is rejected instead of silently saving ephemeral files", () => {
  process.env.STORAGE_DRIVER = "local";
  delete require.cache[require.resolve("../services/storage")];
  const storage = require("../services/storage");
  assert.throws(() => storage.checkStorageEnv(), /Local-disk storage is not supported/);
  delete require.cache[require.resolve("../services/storage")];
});

test.after(() => {
  global.fetch = originalFetch;
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  delete require.cache[require.resolve("../services/storage")];
  delete require.cache[require.resolve("../middleware/uploadAvatar")];
});
