const multer = require("multer");
const crypto = require("crypto");
const { HttpError } = require("../utils/validate");
const { saveFile, deleteFile } = require("../services/storage");

const MAX_BYTES = 2 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1, fields: 8, fieldSize: 4096, parts: 10 },
}).single("logo");

function detectType(buf) {
  if (buf?.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf?.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf?.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return null;
}

const receiveLogo = (req, res, next) =>
  upload(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") return next(new HttpError(413, "Logo must be 2 MB or smaller"));
      if (err.code === "LIMIT_UNEXPECTED_FILE") return next(new HttpError(400, "Unexpected file field"));
      return next(new HttpError(400, "Logo upload failed"));
    }
    return next(err);
  });

async function saveLogo(file) {
  if (!file?.buffer?.length) throw new HttpError(400, "The logo file is empty");
  const type = detectType(file.buffer);
  if (!type) throw new HttpError(400, "Logo must be a PNG, JPG or WebP image");
  try {
    return await saveFile({ folder: "stores", name: crypto.randomBytes(16).toString("hex"), buffer: file.buffer, type });
  } catch (error) {
    console.error("Store logo storage failed:", error.message);
    throw new HttpError(502, "We couldn't save your store logo. Please try again.");
  }
}

async function removeStoredLogo(url) {
  if (typeof url === "string" && (url.includes("res.cloudinary.com/") || url.startsWith("/uploads/stores/"))) {
    await deleteFile(url);
  }
}

module.exports = { receiveLogo, saveLogo, removeStoredLogo, detectType };