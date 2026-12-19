const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const driver = (process.env.STORAGE_DRIVER || (process.env.NODE_ENV === "production" ? "cloudinary" : "local")).toLowerCase();
const isProd = process.env.NODE_ENV === "production";
const UPLOAD_ROOT = path.join(__dirname, "..", "uploads");
const MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

let s3 = null;
function client() {
  if (s3) return s3;
  const { S3Client } = require("@aws-sdk/client-s3");
  s3 = new S3Client({
    region: "auto",
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  });
  return s3;
}

function cloudinaryConfig() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error("Cloudinary storage is not configured. Check CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET.");
  }
  return { cloudName, apiKey, apiSecret };
}

function cloudinarySignature(params, apiSecret) {
  const value = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join("&");
  return crypto.createHash("sha1").update(value + apiSecret).digest("hex");
}

function cloudinaryPublicId(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^\/([^/]+)\/image\/upload\/(?:v[0-9]+\/)?(.+)\.(?:png|jpe?g|webp)$/i);
    if (parsed.hostname !== "res.cloudinary.com" || !match || match[1] !== process.env.CLOUDINARY_CLOUD_NAME) return null;
    return decodeURIComponent(match[2]);
  } catch {
    return null;
  }
}

// Call once at startup.
function checkStorageEnv() {
  if (driver === "local") {
    if (isProd) console.warn("Warning: STORAGE_DRIVER=local in production. Uploads will be lost on redeploy.");
    return;
  }
  if (driver === "cloudinary") {
    cloudinaryConfig();
    return;
  }
  if (driver !== "r2") {
    console.error('STORAGE_DRIVER must be "local", "cloudinary" or "r2"');
    process.exit(1);
  }
  const need = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "R2_PUBLIC_URL"];
  const missing = need.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error("Cannot start. Missing for R2: " + missing.join(", "));
    process.exit(1);
  }
  if (!isProd && !process.env.R2_BUCKET.endsWith("-dev")) {
    console.error("Refusing to use a non-dev R2 bucket outside production (bucket name must end in -dev).");
    process.exit(1);
  }
}

// Saves a file and returns the URL/path to store in the database.
async function saveFile({ folder, name, buffer, type }) {
  if (!/^[a-z]+$/.test(folder) || !/^[a-f0-9]{16,64}$/.test(name) || !MIME[type] || !Buffer.isBuffer(buffer)) {
    throw new Error("Invalid file details");
  }
  const rel = `uploads/${folder}/${name}.${type}`;

  if (driver === "cloudinary") {
    const { cloudName, apiKey, apiSecret } = cloudinaryConfig();
    const timestamp = Math.floor(Date.now() / 1000);
    const cloudFolder = `lumora/${folder}`;
    const transformation = "c_limit,w_1600,q_auto:good";
    const params = { folder: cloudFolder, public_id: name, timestamp, transformation };
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: MIME[type] }), `${name}.${type}`);
    form.append("api_key", apiKey);
    form.append("folder", cloudFolder);
    form.append("public_id", name);
    form.append("timestamp", String(timestamp));
    form.append("transformation", transformation);
    form.append("signature", cloudinarySignature(params, apiSecret));

    const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    let payload;
    try { payload = await response.json(); } catch { throw new Error("Cloudinary returned an unreadable upload response."); }
    if (!response.ok || !payload?.secure_url || payload?.public_id !== `${cloudFolder}/${name}`) {
      throw new Error("Cloudinary could not store the image.");
    }
    return payload.secure_url;
  }

  if (driver === "r2") {
    const { PutObjectCommand } = require("@aws-sdk/client-s3");
    await client().send(new PutObjectCommand({
      Bucket: process.env.R2_BUCKET,
      Key: rel,
      Body: buffer,
      ContentType: MIME[type],
      CacheControl: "public, max-age=31536000, immutable",
    }));
    return `${process.env.R2_PUBLIC_URL.replace(/\/+$/, "")}/${rel}`;
  }

  const full = path.join(UPLOAD_ROOT, folder, `${name}.${type}`);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, buffer);
  return `/${rel}`;
}

// Deletes local, R2 or Cloudinary images by their stored URL. Never throws.
async function deleteFile(urlPath) {
  try {
    if (typeof urlPath !== "string") return;

    if (/^\/uploads\/[a-z]+\/(?:[a-f0-9]{16,64}|[0-9]{13}-[0-9]{1,10})\.(png|jpg|webp)$/.test(urlPath)) {
      const rel = urlPath.slice(1);
      if (driver === "r2") {
        const { DeleteObjectCommand } = require("@aws-sdk/client-s3");
        await client().send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET, Key: rel }));
      } else {
        await fs.unlink(path.join(__dirname, "..", rel));
      }
      return;
    }

    // R2 public URLs must be mapped back to the exact object key created by saveFile.
    if (driver === "r2" && process.env.R2_PUBLIC_URL) {
      const publicBase = new URL(process.env.R2_PUBLIC_URL);
      const candidate = new URL(urlPath);
      const basePath = publicBase.pathname.replace(/\/+$/, "");
      if (candidate.origin === publicBase.origin && candidate.pathname.startsWith(`${basePath}/`)) {
        const key = decodeURIComponent(candidate.pathname.slice(basePath.length + 1));
        if (/^uploads\/[a-z]+\/[a-f0-9]{16,64}\.(png|jpg|webp)$/.test(key)) {
          const { DeleteObjectCommand } = require("@aws-sdk/client-s3");
          await client().send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key }));
          return;
        }
      }
    }

    // Legacy Cloudinary URLs remain deletable during/after a storage migration.
    if (typeof urlPath === "string" && urlPath.includes("res.cloudinary.com/")) {
      const publicId = cloudinaryPublicId(urlPath);
      if (!publicId || !process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) return;
      const { cloudName, apiKey, apiSecret } = cloudinaryConfig();
      const timestamp = Math.floor(Date.now() / 1000);
      const params = { public_id: publicId, timestamp };
      const form = new FormData();
      form.append("public_id", publicId);
      form.append("api_key", apiKey);
      form.append("timestamp", String(timestamp));
      form.append("signature", cloudinarySignature(params, apiSecret));
      await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/destroy`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(20000),
      });
    }
  } catch {
    // Best-effort cleanup must never break the primary product/category action.
  }
}

module.exports = { saveFile, deleteFile, checkStorageEnv, STORAGE_DRIVER: driver, cloudinaryPublicId, cloudinarySignature };