const multer = require("multer");

function detectImage(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpg";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024, files: 1, fields: 20, fieldSize: 100 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.mimetype)) {
      return cb(new Error("Use a PNG, JPG or WebP image."));
    }
    cb(null, true);
  },
});

// Single "image" field, kept in memory until the storage service saves it
// to the configured durable provider (Cloudinary or R2).
const uploadProductImage = (req, res, next) => {
  upload.single("image")(req, res, (err) => {
    if (err) {
      const message = err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE"
        ? "Image size must not exceed 3 MB."
        : (err.message || "Image upload failed.");
      return res.status(400).json({ message });
    }
    if (req.file) {
      const type = detectImage(req.file.buffer);
      if (!type) return res.status(400).json({ message: "Use a valid PNG, JPG or WebP image." });
      req.file.imageType = type;
    }
    return next();
  });
};

module.exports = uploadProductImage;