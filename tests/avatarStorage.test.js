const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");

const previousDriver = process.env.STORAGE_DRIVER;
const previousNodeEnv = process.env.NODE_ENV;
process.env.STORAGE_DRIVER = "local";
process.env.NODE_ENV = "test";
delete require.cache[require.resolve("../services/storage")];
delete require.cache[require.resolve("../middleware/uploadAvatar")];
const { saveAvatarFile, deleteAvatarFile } = require("../middleware/uploadAvatar");
const uploadsRoot = path.join(__dirname, "..", "uploads", "avatars");

test("avatar uploads use the shared storage provider and can be deleted", async () => {
  const req = {
    avatarType: "png",
    file: { buffer: Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3]) },
  };
  const url = await saveAvatarFile(req);
  assert.match(url, /^\/uploads\/avatars\/[a-f0-9]{32}\.png$/);
  const storedPath = path.join(uploadsRoot, path.basename(url));
  assert.deepEqual(await fs.readFile(storedPath), req.file.buffer);
  await deleteAvatarFile(url);
  await assert.rejects(fs.access(storedPath), { code: "ENOENT" });
});

test.after(async () => {
  if (previousDriver === undefined) delete process.env.STORAGE_DRIVER;
  else process.env.STORAGE_DRIVER = previousDriver;
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  delete require.cache[require.resolve("../services/storage")];
  delete require.cache[require.resolve("../middleware/uploadAvatar")];
});
