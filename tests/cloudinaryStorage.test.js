const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const originalEnv = {
  STORAGE_DRIVER: process.env.STORAGE_DRIVER,
  CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
};
const originalFetch = global.fetch;

function loadStorage() {
  process.env.STORAGE_DRIVER = "cloudinary";
  process.env.CLOUDINARY_CLOUD_NAME = "demo-cloud";
  process.env.CLOUDINARY_API_KEY = "test-api-key";
  process.env.CLOUDINARY_API_SECRET = "test-api-secret";
  delete require.cache[require.resolve("../services/storage")];
  return require("../services/storage");
}

test("Cloudinary upload signs required parameters and returns the durable URL", async () => {
  const storage = loadStorage();
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    const form = options.body;
    const timestamp = form.get("timestamp");
    const folder = form.get("folder");
    const publicId = form.get("public_id");
    const transformation = form.get("transformation");
    const signed = "folder=" + folder + "&public_id=" + publicId + "&timestamp=" + timestamp + "&transformation=" + transformation + "test-api-secret";
    assert.equal(form.get("signature"), crypto.createHash("sha1").update(signed).digest("hex"));
    assert.equal(transformation, "c_limit,w_1600,q_auto:good");
    return {
      ok: true,
      json: async () => ({
        secure_url: "https://res.cloudinary.com/demo-cloud/image/upload/v123/lumora/products/0123456789abcdef0123456789abcdef.png",
        public_id: "lumora/products/0123456789abcdef0123456789abcdef",
      }),
    };
  };

  try {
    storage.checkStorageEnv();
    const url = await storage.saveFile({
      folder: "products",
      name: "0123456789abcdef0123456789abcdef",
      buffer: Buffer.from("png bytes"),
      type: "png",
    });
    assert.equal(url, "https://res.cloudinary.com/demo-cloud/image/upload/v123/lumora/products/0123456789abcdef0123456789abcdef.png");
    assert.match(request.url, /demo-cloud\/image\/upload$/);
    assert.equal(request.options.method, "POST");
  } finally {
    global.fetch = originalFetch;
  }
});

test("Cloudinary deletion extracts the public ID and signs the destroy request", async () => {
  const storage = loadStorage();
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    const form = options.body;
    const timestamp = form.get("timestamp");
    const publicId = form.get("public_id");
    const signed = "public_id=" + publicId + "&timestamp=" + timestamp + "test-api-secret";
    assert.equal(form.get("signature"), crypto.createHash("sha1").update(signed).digest("hex"));
    return { ok: true, json: async () => ({ result: "ok" }) };
  };

  try {
    const url = "https://res.cloudinary.com/demo-cloud/image/upload/v123/lumora/products/0123456789abcdef0123456789abcdef.png";
    assert.equal(storage.cloudinaryPublicId(url), "lumora/products/0123456789abcdef0123456789abcdef");
    await storage.deleteFile(url);
    assert.match(request.url, /demo-cloud\/image\/destroy$/);
    assert.equal(request.options.method, "POST");
    assert.equal(request.options.body.get("public_id"), "lumora/products/0123456789abcdef0123456789abcdef");
  } finally {
    global.fetch = originalFetch;
  }
});

test("Cloudinary URL parser rejects unrelated URLs", () => {
  const storage = loadStorage();
  assert.equal(storage.cloudinaryPublicId("https://example.com/image/upload/v123/a.png"), null);
});

test.after(() => {
  global.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete require.cache[require.resolve("../services/storage")];
});
