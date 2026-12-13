const multer = require("multer");

function detectImage(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpg";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024, files: 4, fields: 20, fieldSize: 100 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.mimetype)) {
      return cb(new Error("Use a PNG, JPG or WebP image."));
    }
    cb(null, true);
  },
});

// Supports the new 4-image gallery field and the old single-image field
// while clients roll forward. Files remain in memory only until durable storage.
const uploadProductImage = (req, res, next) => {
  upload.fields([{ name: "images", maxCount: 4 }, { name: "image", maxCount: 1 }])(req, res, (err) => {
    if (err) {
      const message = err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE"
        ? "Each image must not exceed 3 MB before compression."
        : err instanceof multer.MulterError && err.code === "LIMIT_FILE_COUNT"
          ? "A product can have up to 4 images."
          : (err.message || "Image upload failed.");
      return res.status(400).json({ message });
    }
    const files = [...(req.files?.images || []), ...(req.files?.image || [])];
    if (files.length > 4) return res.status(400).json({ message: "A product can have up to 4 images." });
    for (const file of files) {
      const type = detectImage(file.buffer);
      if (!type) return res.status(400).json({ message: "Use valid PNG, JPG or WebP images." });
      file.imageType = type;
    }
    req.productImages = files;
    req.file = files[0] || null;
    return next();
  });
};

module.exports = uploadProductImage;
