const multer = require("multer");
const { HttpError } = require("../utils/validate");

const MAX_FILES = 4;
const MAX_BYTES = 15 * 1024 * 1024;
const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: MAX_FILES, fields: 30, fieldSize: 64 * 1024, parts: 36 },
}).array("images", MAX_FILES);

function detectImageType(buffer) {
  if (buffer?.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer?.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer?.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

function receiveProductImages(req, res, next) {
  parser(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return next(new HttpError(status, error.code === "LIMIT_FILE_SIZE" ? "Each product image must be 15 MB or smaller before compression." : "Choose up to four product images."));
    }
    if (error) return next(error);
    const files = req.files || [];
    for (const file of files) {
      const detected = detectImageType(file.buffer);
      if (!detected) return next(new HttpError(400, "Product images must be real PNG, JPG or WebP files."));
      file.mimetype = detected;
    }
    next();
  });
}

module.exports = { receiveProductImages, detectImageType };