const crypto = require("crypto");
const { HttpError } = require("./validate");

const CLOUD = process.env.CLOUDINARY_CLOUD_NAME;
const API_KEY = process.env.CLOUDINARY_API_KEY;
const API_SECRET = process.env.CLOUDINARY_API_SECRET;

function requireConfig() {
  if (!CLOUD || !API_KEY || !API_SECRET) {
    throw new HttpError(503, "Image storage is not configured. Please contact the site administrator.");
  }
}

function signature(params) {
  const canonical = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join("&");
  return crypto.createHash("sha1").update(canonical + API_SECRET).digest("hex");
}

async function cloudinaryRequest(resource, params, file) {
  requireConfig();
  const timestamp = Math.floor(Date.now() / 1000);
  const signed = { ...params, timestamp };
  const form = new FormData();
  for (const [key, value] of Object.entries(signed)) form.append(key, String(value));
  form.append("api_key", API_KEY);
  form.append("signature", signature(signed));
  if (file) form.append("file", new Blob([file.buffer], { type: file.mimetype || "application/octet-stream" }), file.originalname || "upload.webp");

  const response = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD}/image/${resource}`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    console.error("Cloudinary request failed:", data.error?.message || response.status);
    throw new HttpError(502, "We couldn't store that image. Please try again.");
  }
  return data;
}

async function uploadImageBuffer(file, { folder, maxWidth = 1600, quality = "auto:good" } = {}) {
  if (!file?.buffer?.length) throw new HttpError(400, "The image file is empty.");
  const data = await cloudinaryRequest("upload", {
    folder,
    transformation: `c_limit,w_${maxWidth},q_${quality}`,
    use_filename: false,
    unique_filename: true,
    overwrite: false,
  }, file);
  if (!data.secure_url || !data.public_id) throw new HttpError(502, "Image storage returned an incomplete result.");
  return { url: data.secure_url, publicId: data.public_id };
}

function publicIdFromUrl(url) {
  if (typeof url !== "string" || !url.includes("res.cloudinary.com/") || !url.includes("/image/upload/")) return null;
  try {
    const pathname = new URL(url).pathname;
    const afterUpload = pathname.split("/image/upload/")[1];
    if (!afterUpload) return null;
    const parts = afterUpload.split("/");
    while (parts.length && (parts[0].includes(",") || /^v\d+$/.test(parts[0]))) parts.shift();
    const joined = parts.join("/");
    return joined.replace(/\.[a-z0-9]+$/i, "") || null;
  } catch {
    return null;
  }
}

async function deleteImage(urlOrPublicId) {
  requireConfig();
  const publicId = String(urlOrPublicId || "").includes("res.cloudinary.com/")
    ? publicIdFromUrl(urlOrPublicId)
    : String(urlOrPublicId || "");
  if (!publicId) return;
  try {
    await cloudinaryRequest("destroy", { public_id: publicId, invalidate: true });
  } catch (error) {
    console.error("Cloudinary cleanup failed:", error.message);
  }
}

function deliveryUrl(url, width = 1200) {
  if (typeof url !== "string" || !url.includes("/image/upload/")) return url || "";
  const safeWidth = Math.max(120, Math.min(2000, Math.round(Number(width) || 1200)));
  return url.replace("/image/upload/", `/image/upload/f_auto,q_auto,c_limit,w_${safeWidth}/`);
}

module.exports = { uploadImageBuffer, deleteImage, publicIdFromUrl, deliveryUrl };