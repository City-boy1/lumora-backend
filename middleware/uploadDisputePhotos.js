const multer = require("multer");
const crypto = require("crypto");
const { saveFile, deleteFile } = require("../services/storage");

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 3;
const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: MAX_FILES, fields: 20, fieldSize: 10 * 1024 },
}).array("images", MAX_FILES);

function detectType(buf) {
  if (buf?.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf?.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf?.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

function uploadDisputePhotos(req, res, next) {
  parser(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") return res.status(400).json({ message: "Each photo must be 5 MB or smaller" });
      if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") return res.status(400).json({ message: `You can add up to ${MAX_FILES} photos` });
      return next(err);
    }
    const files = req.files || [];
    req.photoTypes = [];
    for (const file of files) {
      const type = detectType(file.buffer);
      if (!type) return res.status(400).json({ message: "Photos must be PNG, JPG or WebP images" });
      req.photoTypes.push(type);
    }
    next();
  });
}

async function deleteDisputePhotos(urls) {
  await Promise.all((urls || []).map((url) => deleteFile(url)));
}

async function saveDisputePhotos(req) {
  const files = req.files || [];
  const saved = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const url = await saveFile({
        folder: "disputes",
        name: crypto.randomBytes(16).toString("hex"),
        buffer: files[i].buffer,
        type: req.photoTypes[i],
      });
      saved.push(url);
    }
    return saved;
  } catch (error) {
    await deleteDisputePhotos(saved);
    throw error;
  }
}

module.exports = { uploadDisputePhotos, saveDisputePhotos, deleteDisputePhotos };