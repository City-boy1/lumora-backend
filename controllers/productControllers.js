const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const REGEX_SPECIAL = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);
const escapeRegex = (value) => {
  const special = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);
  return Array.from(String(value), (char) => special.has(char) ? "\\" + char : char).join("");
};

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      if (color) variantConditions.color = { $regex: `^${escapeRegex(color)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      , $options: "i" };
      if (size) variantConditions.size = { $regex: `^${escapeRegex(size)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      if (color) variantConditions.color = { $regex: `^${escapeRegex(color)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      , $options: "i" };
      , $options: "i" };
      if (Object.keys(attributeConditions).length) variantConditions.attributes = attributeConditions;
      if (Object.keys(variantConditions).length) match.variants = { $elemMatch: variantConditions };
    }
 
    if (!category && (typeof req.query.color === "string" || typeof req.query.size === "string")) {
      const variantConditions = {};
      if (typeof req.query.color === "string" && req.query.color.trim()) { const value = req.query.color.trim().slice(0, 40); variantConditions.color = { $regex: `^${escapeRegex(value)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      if (color) variantConditions.color = { $regex: `^${escapeRegex(color)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      , $options: "i" };
      if (size) variantConditions.size = { $regex: `^${escapeRegex(size)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      if (color) variantConditions.color = { $regex: `^${escapeRegex(color)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      , $options: "i" };
      , $options: "i" };
      if (Object.keys(attributeConditions).length) variantConditions.attributes = attributeConditions;
      if (Object.keys(variantConditions).length) match.variants = { $elemMatch: variantConditions };
    }
 
    if (!category && (typeof req.query.color === "string" || typeof req.query.size === "string")) {
      const variantConditions = {};
      , $options: "i" }; }
      if (typeof req.query.size === "string" && req.query.size.trim()) { const value = req.query.size.trim().slice(0, 40); variantConditions.size = { $regex: `^${escapeRegex(value)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      if (color) variantConditions.color = { $regex: `^${escapeRegex(color)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      , $options: "i" };
      if (size) variantConditions.size = { $regex: `^${escapeRegex(size)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      if (color) variantConditions.color = { $regex: `^${escapeRegex(color)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      , $options: "i" };
      , $options: "i" };
      if (Object.keys(attributeConditions).length) variantConditions.attributes = attributeConditions;
      if (Object.keys(variantConditions).length) match.variants = { $elemMatch: variantConditions };
    }
 
    if (!category && (typeof req.query.color === "string" || typeof req.query.size === "string")) {
      const variantConditions = {};
      if (typeof req.query.color === "string" && req.query.color.trim()) { const value = req.query.color.trim().slice(0, 40); variantConditions.color = { $regex: `^${escapeRegex(value)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      if (color) variantConditions.color = { $regex: `^${escapeRegex(color)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      , $options: "i" };
      if (size) variantConditions.size = { $regex: `^${escapeRegex(size)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      if (color) variantConditions.color = { $regex: `^${escapeRegex(color)}const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const UserSettings = require("../models/settings")
const { notifyProductSubmitted } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");
const Store = require("../models/store");
const SubOrder = require("../models/subOrder");
let bestSellingCache = { products: null, expiresAt: 0 };
const { attachStores } = require("../utils/storeInfo");

// Sellers whose products buyers must NOT see: either the seller turned their store off
// (settings.seller.showStore) OR an admin suspended the store (Store.status). The two
// flags stay separate; hidden if either one applies.
// Tiny process-local TTL cache avoids two seller-visibility queries on every shop request.
// A short expiry keeps admin/store changes visible quickly and needs no paid Redis service.
let hiddenSellerCache = { ids: [], expiresAt: 0 };
const getHiddenSellerIds = async () => {
  if (hiddenSellerCache.expiresAt > Date.now()) return hiddenSellerCache.ids;
  const [switchedOff, suspended] = await Promise.all([
    UserSettings.find({ "seller.showStore": false }).select("user").lean(),
    Store.find({ status: "suspended" }).select("owner").lean(),
  ]);
  const ids = [...switchedOff.map((d) => d.user), ...suspended.map((s) => s.owner)];
  hiddenSellerCache = { ids, expiresAt: Date.now() + 15_000 };
  return ids;
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasConfirmedSellerPayoutDestination = async (sellerId) => {
  const destination = await require("../models/sellerPayoutDestination")
    .findOne({ seller: sellerId })
    .select("status sellerConfirmedAt")
    .lean();
  return !!destination && destination.status === "confirmed" && !!destination.sellerConfirmedAt;
};
const removeImageFile = async (imgUrl) => {
  if (imgUrl) await deleteFile(imgUrl);
};

// Respond with an error and clean up a newly stored image if validation/save failed.
const fail = (req, res, status, message) => {
  const uploaded = [...(req.uploadedImageUrls || []), req.uploadedImageUrl].filter(Boolean);
  for (const url of uploaded) void removeImageFile(url);
  req.uploadedImageUrls = null;
  req.uploadedImageUrl = null;
  return res.status(status).json({ message });
};

const parseVariants = (raw, allowedAttributes = []) => {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); }
    catch { return { error: "Product options contain invalid JSON" }; }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
    return { error: "Add between 1 and 100 product options" };
  }

  const definitions = Array.isArray(allowedAttributes) ? allowedAttributes : [];
  const allowedKeys = new Set(definitions.map((item) => item.key));
  const variants = [];
  const seen = new Set();

  for (const v of parsed) {
    const price = Number(v?.price);
    const stock = Number(v?.stock);
    if (v?.price === "" || v?.price == null || !Number.isFinite(price) || price < 0) {
      return { error: "Every option needs a valid price" };
    }
    if (v?.stock === "" || v?.stock == null || !Number.isInteger(stock) || stock < 0) {
      return { error: "Every option needs a whole-number stock quantity" };
    }

    const rawAttributes = v?.attributes && typeof v.attributes === "object" && !Array.isArray(v.attributes)
      ? v.attributes : {};
    const attributes = {};
    for (const definition of definitions) {
      const value = typeof rawAttributes[definition.key] === "string" ? rawAttributes[definition.key].trim() : "";
      if (definition.required !== false && !value) {
        return { error: `Choose ${definition.label} for every option` };
      }
      if (value && Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) {
        return { error: `Choose a valid ${definition.label}` };
      }
      if (value) attributes[definition.key] = value;
    }
    // Keep legacy colour/size data readable while new listings use category-defined attributes.
    const color = typeof v?.color === "string" ? v.color.trim() : (attributes.color || "");
    const size = typeof v?.size === "string" ? v.size.trim() : (attributes.size || "");
    if (!definitions.length) {
      if (color) attributes.color = color;
      if (size) attributes.size = size;
      for (const [key, value] of Object.entries(rawAttributes)) {
        if (/^[a-z][a-z0-9_]{0,39}$/.test(key) && typeof value === "string" && value.trim()) attributes[key] = value.trim().slice(0, 80);
      }
    }
    const signature = JSON.stringify(Object.entries(attributes).sort(([a],[b]) => a.localeCompare(b)));
    if (seen.has(signature)) return { error: "Each product option must be unique" };
    seen.add(signature);

    const imageIndex = v?.imageIndex === "" || v?.imageIndex == null ? null : Number(v.imageIndex);
    if (imageIndex !== null && (!Number.isInteger(imageIndex) || imageIndex < 0)) {
      return { error: "Choose a valid image for this option" };
    }
    variants.push({ color, size, attributes, price, stock, imageIndex });
  }
  return { variants };
};

// Loads a product and makes sure the caller owns it (or is an admin).
const loadManagedProduct = async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    fail(req, res, 400, "Invalid product ID");
    return null;
  }

  const product = await Product.findById(id);

  if (!product) {
    fail(req, res, 404, "Product not found");
    return null;
  }

  const isOwner = String(product.createdBy) === getUserId(req);
  if (!isOwner && req.user?.role !== "admin") {
    fail(req, res, 403, "You can only manage your own products");
    return null;
  }

  return product;
};

/* ---------- Public (guests, buyers) ---------- */

// GET /api/products?search=&category=<id or slug>&sort=newest|oldest
const SORT_OPTIONS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, createdAt: -1, _id: -1 },
  price_asc: { minPrice: 1, _id: 1 },
  price_desc: { minPrice: -1, _id: -1 },
};
 
// "" or "abc" or undefined -> null, "12.5" -> 12.5
const toNumber = (value) => {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
 
const getProducts = async (req, res) => {
  try {
    const { search, category, sort, minRating, minPrice, maxPrice, inStock, page, limit } =
      req.query;
 
    // ---- Paging numbers (only used when the client sends "page") ----
    const paginated = page !== undefined;
    const pageNum = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 48);
 
    const send = (products, total = products.length) => {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json(
        paginated
          ? { products, total, page: pageNum, pages: Math.ceil(total / limitNum) }
          : products
      );
    };

    // ---- 1. Filters on stored fields ----
    const match = {
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    };
 
    if (search && String(search).trim()) {
      const normalized = String(search).trim().slice(0, 100).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
      const aliasGroups = [
        { slug: "fashion", words: ["fashion", "clothing", "apparel", "dress", "dresses", "shoes", "footwear", "bags", "accessories", "jewellery"] },
        { slug: "phones-electronics", words: ["phone", "phones", "mobile", "mobiles", "smartphone", "smartphones", "iphone", "android", "electronics"] },
        { slug: "computers-office", words: ["laptop", "laptops", "computer", "computers", "pc", "notebook"] },
        { slug: "home-living", words: ["home", "furniture", "decor", "kitchen", "bedding"] },
        { slug: "beauty-personal-care", words: ["beauty", "skincare", "makeup", "cosmetics", "haircare", "fragrance"] },
        { slug: "sports-outdoors", words: ["sport", "sports", "fitness", "gym", "outdoor"] },
        { slug: "baby-kids-toys", words: ["baby", "kids", "children", "toys", "toys-games"] },
        { slug: "food-groceries", words: ["food", "groceries", "grocery", "drinks", "produce"] },
        { slug: "automotive", words: ["car", "cars", "automotive", "vehicle", "motorbike"] },
        { slug: "books-stationery", words: ["book", "books", "stationery", "school", "art"] },
      ];
      const terms = normalized.split(" ").filter(Boolean);
      const matchedAlias = terms.length === 1
        ? aliasGroups.find((group) => group.words.some((word) => word === terms[0] || (terms[0].length >= 4 && word.startsWith(terms[0]))))
        : null;
      const allCategories = await Category.find({ isActive: true }).select("_id parent name slug").lean();
      let matchingCategories;
      if (matchedAlias) {
        const root = allCategories.find((item) => !item.parent && item.slug === matchedAlias.slug);
        matchingCategories = root
          ? [root, ...allCategories.filter((item) => String(item.parent) === String(root._id))]
          : [];
      } else {
        matchingCategories = allCategories.filter((item) => {
          const haystack = (String(item.name || "") + " " + String(item.slug || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ");
          return terms.every((term) => haystack.includes(term));
        });
      }
      const matchingIds = matchingCategories.map((item) => item._id);
      const searchClauses = [{ $text: { $search: normalized } }];
      if (matchingIds.length) searchClauses.push({ category: { $in: matchingIds } });
      match.$or = searchClauses;
    }
    if (category) {
      const categoryQuery = isValidObjectId(category)
        ? { _id: new mongoose.Types.ObjectId(category), isActive: true }
        : { slug: String(category).slice(0, 100), isActive: true };
      const found = await Category.findOne(categoryQuery).select("_id variantAttributes").lean();
      if (!found) return send([]);
      // A parent selection includes its active children; a leaf selection stays precise.
      const descendants = await Category.find({ parent: found._id, isActive: true }).distinct("_id");
      match.category = { $in: [found._id, ...descendants] };

      // Only category-declared attributes may become database filters.
      const definitions = new Map((found.variantAttributes || []).map((item) => [item.key, item]));
      const attributeConditions = {};
      for (const [queryKey, rawValue] of Object.entries(req.query)) {
        if (!queryKey.startsWith("attr_")) continue;
        const key = queryKey.slice(5);
        const definition = definitions.get(key);
        if (!definition || typeof rawValue !== "string") continue;
        const value = rawValue.trim().slice(0, 80);
        if (!value) continue;
        if (Array.isArray(definition.options) && definition.options.length && !definition.options.includes(value)) return send([]);
        attributeConditions[key] = value;
      }
      const variantConditions = {};
      const color = typeof req.query.color === "string" ? req.query.color.trim().slice(0, 40) : "";
      const size = typeof req.query.size === "string" ? req.query.size.trim().slice(0, 40) : "";
      , $options: "i" };
      , $options: "i" };
      if (Object.keys(attributeConditions).length) variantConditions.attributes = attributeConditions;
      if (Object.keys(variantConditions).length) match.variants = { $elemMatch: variantConditions };
    }
 
    if (!category && (typeof req.query.color === "string" || typeof req.query.size === "string")) {
      const variantConditions = {};
      , $options: "i" }; }
      , $options: "i" }; }
      if (Object.keys(variantConditions).length) match.variants = { $elemMatch: variantConditions };
    }

    const ratingMin = toNumber(minRating);
    if (ratingMin && ratingMin > 0) {
      match.ratingAverage = { $gte: Math.min(ratingMin, 5) };
    }
 
    if (inStock === "true") {
      match.totalStock = { $gt: 0 };
    }
 
    // ---- 2. Pipeline: filter, work out the "from" price, filter by it, sort ----
    const pipeline = [{ $match: match }];
 
    const priceRange = {};
    const priceMin = toNumber(minPrice);
    const priceMax = toNumber(maxPrice);
    if (priceMin !== null) priceRange.$gte = priceMin;
    if (priceMax !== null) priceRange.$lte = priceMax;
    if (Object.keys(priceRange).length) pipeline.push({ $match: { minPrice: priceRange } });
 
    // Own keys only: ?sort=constructor or ?sort=__proto__ must not reach the database.
    const sortKey = typeof sort === "string" && Object.prototype.hasOwnProperty.call(SORT_OPTIONS, sort) ? sort : "newest";
    if (search && sortKey === "newest") {
      pipeline.push({ $addFields: { _searchScore: { $meta: "textScore" } } });
      pipeline.push({ $sort: { _searchScore: -1, ...SORT_OPTIONS[sortKey] } });
    } else {
      pipeline.push({ $sort: SORT_OPTIONS[sortKey] });
    }
 
    const populateCategory = (items) =>
      Product.populate(items, { path: "category", select: "name slug" });
 
    // ---- 3a. Old behaviour: everything, no paging ----
    if (!paginated) {
      const items = await Product.aggregate(pipeline);
      await populateCategory(items);
      return send(await attachStores(items));
    }
 
    // ---- 3b. One page of results, plus the total count, in a single query ----
    const [result] = await Product.aggregate([
      ...pipeline,
      {
        $facet: {
          items: [{ $skip: (pageNum - 1) * limitNum }, { $limit: limitNum }],
          total: [{ $count: "count" }],
        },
      },
    ]);
 
    const items = result.items;
    const total = result.total[0]?.count || 0;
    await populateCategory(items);
 
    return send(await attachStores(items), total);
  } catch (err) {
    console.error("getProducts:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};


/* GET /api/products/best-selling - based only on delivered orders */
const getBestSellingProducts = async (req, res) => {
  try {
    if (bestSellingCache.products && bestSellingCache.expiresAt > Date.now()) {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      return res.status(200).json({ products: bestSellingCache.products });
    }
    const [hiddenSellerIds, sold] = await Promise.all([
      getHiddenSellerIds(),
      SubOrder.aggregate([
        { $match: { status: "delivered" } },
        { $unwind: "$items" },
        { $match: { "items.product": { $ne: null }, "items.quantity": { $gt: 0 } } },
        { $group: { _id: "$items.product", unitsSold: { $sum: "$items.quantity" } } },
        { $sort: { unitsSold: -1, _id: 1 } },
        { $limit: 24 },
      ]),
    ]);
    const ids = sold.map((item) => item._id);
    if (!ids.length) {
      res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
      bestSellingCache = { products: [], expiresAt: Date.now() + 60_000 };
      return res.status(200).json({ products: [] });
    }
    const found = await Product.find({
      _id: { $in: ids }, reviewStatus: "approved", totalStock: { $gt: 0 },
      createdBy: { $nin: hiddenSellerIds },
    }).populate("category", "name slug").lean();
    const byId = new Map(found.map((item) => [String(item._id), item]));
    const ordered = sold.map((item) => byId.get(String(item._id))).filter(Boolean).slice(0, 8);
    const products = await attachStores(ordered);
    bestSellingCache = { products, expiresAt: Date.now() + 60_000 };
    res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
    return res.status(200).json({ products });
  } catch (err) {
    console.error("getBestSellingProducts:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

// GET /api/products/:id  (approved only)
const getProduct = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid product ID" });
    }

    const product = await Product.findOne({
      _id: id,
      reviewStatus: "approved",
      createdBy: { $nin: await getHiddenSellerIds() },
    }).populate("category", "name slug");

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=300");
    return res.status(200).json(product);
  } catch (err) {
    console.error("getProduct:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

/* ---------- Seller ---------- */

// GET /api/products/mine  (every status, so the owner can see pending/rejected)
const getMyProducts = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Authentication required" });

    const products = await Product.find({ createdBy: userId })
      .populate("category", "name slug")
      .sort({ createdAt: -1 });

    return res.status(200).json(products);
  } catch (err) {
    console.error("getMyProducts:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/products  (multipart: title, description, category, variants, image)
const createProduct = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return fail(req, res, 401, "Authentication required");

    const payoutSetupRequired = req.user?.role === "seller" && !(await hasConfirmedSellerPayoutDestination(userId));

    const uploadedFiles = req.productImages || (req.file ? [req.file] : []);
    if (!uploadedFiles.length) return fail(req, res, 400, "At least one product image is required.");
    if (uploadedFiles.length > 4) return fail(req, res, 400, "A product can have up to 4 images.");

    const { title, description, category } = req.body;

    if (
      typeof title !== "string" || !title.trim() ||
      typeof description !== "string" || !description.trim()
    ) {
      return fail(req, res, 400, "Title and description are required");
    }

    if (!category || !isValidObjectId(category)) {
      return fail(req, res, 400, "Choose a valid category");
    }

    const categoryExists = await Category.findById(category);
    if (!categoryExists) {
      return fail(req, res, 400, "The selected category does not exist");
    }

    const { variants, error } = parseVariants(req.body.variants, categoryExists.variantAttributes);
    if (error) return fail(req, res, 400, error);

    const imageUrls = [];
    req.uploadedImageUrls = imageUrls;
    for (const file of uploadedFiles) {
      const url = await saveFile({ folder: "products", name: crypto.randomBytes(16).toString("hex"), buffer: file.buffer, type: file.imageType });
      imageUrls.push(url);
    }
    if (variants.some((variant) => variant.imageIndex !== null && variant.imageIndex >= imageUrls.length)) {
      return fail(req, res, 400, "A variant references an image that was not uploaded.");
    }
    const variantsWithImages = variants.map((variant) => ({
      ...variant,
      imageUrl: variant.imageIndex === null ? "" : imageUrls[variant.imageIndex],
    }));
    const imgUrl = imageUrls[0];
    const product = await Product.create({
      title: title.trim(),
      description: description.trim(),
      imgUrl,
      images: imageUrls,
      category: categoryExists._id,
      variants: variantsWithImages,
      createdBy: userId,
      reviewStatus: "pending",
    });

    req.uploadedImageUrls = null;
    await product.populate("category", "name slug");

    await notifyProductSubmitted({ product });

    return res.status(201).json({
      message: "Product submitted successfully and is awaiting approval",
      payoutSetupRequired,
      product,
    });
  } catch (err) {
    console.error("createProduct:", err);
    if (err.name === "ValidationError") return fail(req, res, 400, err.message);
    return fail(req, res, 500, "Server Error");
  }
};

// PUT /api/products/:id  (any change sends the product back to review)
const updateProduct = async (req, res) => {
  try {
    const product = await loadManagedProduct(req, res);
    if (!product) return;

    const { title, description, category } = req.body;

    if (title !== undefined && (typeof title !== "string" || !title.trim())) {
      return fail(req, res, 400, "Title cannot be empty");
    }

    if (description !== undefined && (typeof description !== "string" || !description.trim())) {
      return fail(req, res, 400, "Description cannot be empty");
    }

    let categoryId;
    if (category !== undefined) {
      if (!isValidObjectId(category)) return fail(req, res, 400, "Invalid category");
      const categoryExists = await Category.findById(category);
      if (!categoryExists) {
        return fail(req, res, 400, "The selected category does not exist");
      }
      categoryId = categoryExists._id;
    }

    let variants;
    if (req.body.variants !== undefined) {
      const targetCategory = categoryId || product.category;
      const categoryForOptions = await Category.findById(targetCategory).select("variantAttributes").lean();
      const parsed = parseVariants(req.body.variants, categoryForOptions?.variantAttributes || []);
      if (parsed.error) return fail(req, res, 400, parsed.error);
      variants = parsed.variants;
    }

    const uploadedFiles = req.productImages || (req.file ? [req.file] : []);
    if (uploadedFiles.length > 4) return fail(req, res, 400, "Upload no more than 4 new images at a time.");
    const oldImages = product.images?.length ? [...product.images] : [product.imgUrl].filter(Boolean);
    let keptImages = oldImages;
    if (req.body.existingImages !== undefined) {
      let requested;
      try { requested = JSON.parse(req.body.existingImages); } catch { return fail(req, res, 400, "The selected product gallery is invalid."); }
      if (!Array.isArray(requested) || requested.length > 4 || requested.some((url) => typeof url !== "string" || !oldImages.includes(url))) {
        return fail(req, res, 400, "Only existing images from this product can be kept.");
      }
      keptImages = [...new Set(requested)];
    }
    if (keptImages.length + uploadedFiles.length > 4) return fail(req, res, 400, "A product can have up to 4 images.");
    if (!keptImages.length && !uploadedFiles.length) return fail(req, res, 400, "Keep or upload at least one product image.");
    let activeImages = [...keptImages];

    if (title !== undefined) product.title = title.trim();
    if (description !== undefined) product.description = description.trim();
    if (categoryId) product.category = categoryId;
    if (uploadedFiles.length) {
      req.uploadedImageUrls = [];
      for (const file of uploadedFiles) {
        const url = await saveFile({ folder: "products", name: crypto.randomBytes(16).toString("hex"), buffer: file.buffer, type: file.imageType });
        activeImages.push(url);
        req.uploadedImageUrls.push(url);
      }
    }
    if (keptImages.length !== oldImages.length || oldImages.some((url, i) => url !== keptImages[i]) || uploadedFiles.length) {
      product.images = activeImages;
      product.imgUrl = activeImages[0];
    }
    if (variants) {
      if (variants.some((variant) => variant.imageIndex !== null && variant.imageIndex >= activeImages.length)) {
        return fail(req, res, 400, "A variant references an image that is not in this product gallery.");
      }
      product.variants = variants.map((variant) => ({
        ...variant,
        imageUrl: variant.imageIndex === null ? "" : activeImages[variant.imageIndex],
      }));
    }

    const wasPending = product.reviewStatus === "pending"; 

    product.reviewStatus = "pending";
    product.rejectionReason = null;
    product.reviewedBy = null;
    product.reviewedAt = null;

    await product.save();
    req.uploadedImageUrls = null;
    for (const oldImage of oldImages) {
      if (!activeImages.includes(oldImage)) await removeImageFile(oldImage);
    }

    const payoutSetupRequired = req.user?.role === "seller" && !(await hasConfirmedSellerPayoutDestination(getUserId(req)));
    await product.populate("category", "name slug");

        if (!wasPending && req.user?.role !== "admin") await notifyProductSubmitted({ product, edited: true });

    return res.status(200).json({
      message: "Product updated and submitted for approval",
      payoutSetupRequired,
      product,
    });
  } catch (err) {
    console.error("updateProduct:", err);
    if (err.name === "ValidationError") return fail(req, res, 400, err.message);
    return fail(req, res, 500, "Server Error");
  }
};

// DELETE /api/products/:id
const deleteProduct = async (req, res) => {
  try {
    const product = await loadManagedProduct(req, res);
    if (!product) return;

    const images = product.images?.length ? product.images : [product.imgUrl].filter(Boolean);
    await product.deleteOne();
    for (const image of new Set(images)) await removeImageFile(image);

    return res.status(200).json({ message: "Product deleted successfully" });
  } catch (err) {
    console.error("deleteProduct:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  getProducts,
  getBestSellingProducts,
  getProduct,
  getMyProducts,
  createProduct,
  updateProduct,
  deleteProduct,
  parseVariants,
};