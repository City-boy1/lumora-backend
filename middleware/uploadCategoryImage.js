const multer = require("multer");
const crypto = require("crypto");

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 10, fieldSize: 10 * 1024 },
}).single("image");

function detectImage(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpg";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

module.exports = function uploadCategoryImage(req, res, next) {
  parser(req, res, (error) => {
    if (error) {
      const message = error.code === "LIMIT_FILE_SIZE"
        ? "Category image must be 5 MB or smaller."
        : "Category image upload failed.";
      return res.status(400).json({ message });
    }
    if (req.file) {
      const type = detectImage(req.file.buffer);
      if (!type) return res.status(400).json({ message: "Use a valid PNG, JPG or WebP image." });
      req.categoryImage = { buffer: req.file.buffer, type, name: crypto.randomBytes(16).toString("hex") };
    }
    next();
  });
};
