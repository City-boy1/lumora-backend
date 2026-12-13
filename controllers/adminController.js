const mongoose = require("mongoose");
const Product = require("../models/product");
const Category = require("../models/category");
const { logAudit } = require("../utils/audit");
const { notifyProductDecision } = require("../utils/productNotify");
const { saveFile, deleteFile } = require("../services/storage");

const VALID_STATUSES = ["pending", "approved", "rejected"];
const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const getUserId = (req) => {
  const u = req.user;
  const id = u?.id || u?._id || u?.userId;
  return id ? String(id) : null;
};

const slugify = (s) =>
  s
    .toLowerCase()
    .trim()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const cleanName = (raw) => (typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "");

const resolveCategoryImage = async (req, previous = "") => {
  if (!req.categoryImage) return previous;
  const { buffer, type, name } = req.categoryImage;
  return saveFile({ folder: "categories", name, buffer, type });
};


/* ---------- Product review ---------- */

// GET /api/admin/products?status=pending|approved|rejected|all
const getProductsForReview = async (req, res) => {
  try {
    const status = req.query.status || "pending";

    if (status !== "all" && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ message: "Invalid status filter" });
    }

    const filter = status === "all" ? {} : { reviewStatus: status };

    const products = await Product.find(filter)
      .populate("category", "name slug")
      .populate("createdBy", "name email")
      .sort({ createdAt: -1 });

    return res.status(200).json(products);
  } catch (err) {
    console.error("getProductsForReview:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

// PATCH /api/admin/products/:id/approve
const approveProduct = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid product ID" });
    }

    const productOwner = await Product.findById(req.params.id).select("createdBy").lean();
    if (!productOwner) return res.status(404).json({ message: "Product not found" });
    const ProductOwner = require("../models/user");
    const owner = await ProductOwner.findById(productOwner.createdBy).select("role").lean();
    const payoutDestination = owner?.role === "seller"
      ? await require("../models/sellerPayoutDestination").findOne({ seller: productOwner.createdBy })
        .select("status sellerConfirmedAt").lean()
      : null;
    if (owner?.role === "seller" && (!payoutDestination || payoutDestination.status !== "confirmed" || !payoutDestination.sellerConfirmedAt)) {
      return res.status(409).json({
        code: "SELLER_PAYOUT_SETUP_REQUIRED",
        message: "The seller has submitted this product, but must add and confirm payout details before it can be approved and go live.",
      });
    }

    // Atomic: only a product that is not approved yet can be approved,
    // so a double click can never notify the seller twice.
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, reviewStatus: { $ne: "approved" } },
      {
        reviewStatus: "approved",
        rejectionReason: null,
        reviewedBy: getUserId(req),
        reviewedAt: new Date(),
      },
      { returnDocument: "after" }
    );

    if (!product) {
      const exists = await Product.exists({ _id: req.params.id });
      return exists
        ? res.status(409).json({ message: "This product is already approved" })
        : res.status(404).json({ message: "Product not found" });
    }

    await logAudit(req, {
      action: "product_approved",
      targetType: "product",
      targetId: product._id,
      targetLabel: product.title,
    });
    await notifyProductDecision({ product, approved: true });

    return res.status(200).json({ message: "Product approved", product });
  } catch (err) {
    console.error("approveProduct:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

// PATCH /api/admin/products/:id/reject   body: { reason }
const rejectProduct = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid product ID" });
    }

    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason) {
      return res.status(400).json({ message: "Give a reason so the seller can fix the product" });
    }
    if (reason.length > 300) {
      return res.status(400).json({ message: "Keep the reason to 300 characters or fewer" });
    }

    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, reviewStatus: { $ne: "rejected" } },
      {
        reviewStatus: "rejected",
        rejectionReason: reason,
        reviewedBy: getUserId(req),
        reviewedAt: new Date(),
      },
      { returnDocument: "after" }
    );

    if (!product) {
      const exists = await Product.exists({ _id: req.params.id });
      return exists
        ? res.status(409).json({ message: "This product is already rejected" })
        : res.status(404).json({ message: "Product not found" });
    }

    await logAudit(req, {
      action: "product_rejected",
      targetType: "product",
      targetId: product._id,
      targetLabel: product.title,
      reason,
    });
    await notifyProductDecision({ product, approved: false, reason });

    return res.status(200).json({ message: "Product rejected", product });
  } catch (err) {
    console.error("rejectProduct:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

/* ---------- Categories ---------- */

const parseVariantAttributes = (raw) => {
  if (raw === undefined || raw === null || raw === "") return [];
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { throw Object.assign(new Error("Product options must be valid JSON"), { statusCode: 400 }); }
  }
  if (!Array.isArray(value) || value.length > 12) throw Object.assign(new Error("Add no more than 12 product option types"), { statusCode: 400 });
  const seen = new Set();
  return value.map((item) => {
    const key = typeof item?.key === "string" ? item.key.trim().toLowerCase() : "";
    const label = cleanName(item?.label);
    const options = Array.isArray(item?.options) ? item.options.map(cleanName).filter(Boolean) : [];
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || !label || label.length > 40 || seen.has(key) || options.length > 40 || options.some((v) => v.length > 80)) {
      throw Object.assign(new Error("Each product option needs a unique key, label and valid option list"), { statusCode: 400 });
    }
    seen.add(key);
    return { key, label, options: [...new Set(options)], required: item.required !== false };
  });
};

const resolveParent = async (parentId, currentId = null) => {
  if (!parentId) return null;
  if (!isValidObjectId(parentId) || (currentId && String(parentId) === String(currentId))) {
    throw Object.assign(new Error("Choose a valid parent category"), { statusCode: 400 });
  }
  const parent = await Category.findById(parentId).select("_id parent").lean();
  if (!parent || parent.parent) throw Object.assign(new Error("Categories can have one parent level only"), { statusCode: 400 });
  return parent._id;
};

// GET /api/admin/categories
const getCategoriesAdmin = async (req, res) => {
  try {
    const [categories, counts] = await Promise.all([
      Category.find().sort({ parent: 1, sortOrder: 1, name: 1 }).lean(),
      Product.aggregate([{ $group: { _id: "$category", count: { $sum: 1 } } }]),
    ]);
    const countMap = new Map(counts.map((item) => [String(item._id), item.count]));
    return res.status(200).json(categories.map((item) => ({
      ...item, productCount: countMap.get(String(item._id)) || 0,
    })));
  } catch (err) {
    console.error("getCategoriesAdmin:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

const createCategory = async (req, res) => {
  try {
    const name = cleanName(req.body?.name);
    if (name.length < 2 || name.length > 40) return res.status(400).json({ message: "Category name must be 2 to 40 characters" });
    const slug = slugify(name);
    if (!slug) return res.status(400).json({ message: "Category name must contain letters or numbers" });
    const parent = await resolveParent(req.body?.parent);
    const variantAttributes = parseVariantAttributes(req.body?.variantAttributes);
    const imageUrl = await resolveCategoryImage(req);
    const category = await Category.create({ name, slug, parent, variantAttributes, imageUrl });
    await logAudit(req, { action: "category_created", targetType: "category", targetId: category._id, targetLabel: category.name });
    return res.status(201).json({ message: "Category created", category });
  } catch (err) {
    if (err.statusCode === 400) return res.status(400).json({ message: err.message });
    if (err.code === 11000) return res.status(409).json({ message: "A category with that name already exists" });
    console.error("createCategory:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

const updateCategory = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid category ID" });
    const before = await Category.findById(req.params.id).lean();
    if (!before) return res.status(404).json({ message: "Category not found" });
    const name = req.body?.name === undefined ? before.name : cleanName(req.body.name);
    if (name.length < 2 || name.length > 40) return res.status(400).json({ message: "Category name must be 2 to 40 characters" });
    const slug = slugify(name);
    if (!slug) return res.status(400).json({ message: "Category name must contain letters or numbers" });
    const parent = req.body?.parent === undefined ? before.parent : await resolveParent(req.body.parent, req.params.id);
    const variantAttributes = req.body?.variantAttributes === undefined ? before.variantAttributes : parseVariantAttributes(req.body.variantAttributes);
    if (!parent && await Category.exists({ parent: req.params.id })) {
      // A category with children cannot be moved into the child level.
      if (req.body?.parent) throw Object.assign(new Error("Move or remove this category's children first"), { statusCode: 400 });
    }
    const imageUrl = await resolveCategoryImage(req, before.imageUrl || "");
    const category = await Category.findByIdAndUpdate(req.params.id, { name, slug, parent, variantAttributes, imageUrl }, { returnDocument: "after", runValidators: true });
    if (before.imageUrl && before.imageUrl !== imageUrl) await deleteFile(before.imageUrl);
    await logAudit(req, { action: "category_updated", targetType: "category", targetId: category._id, targetLabel: category.name, meta: { from: before.name, imageChanged: before.imageUrl !== imageUrl } });
    return res.status(200).json({ message: "Category updated", category });
  } catch (err) {
    if (err.statusCode === 400) return res.status(400).json({ message: err.message });
    if (err.code === 11000) return res.status(409).json({ message: "A category with that name already exists" });
    console.error("updateCategory:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

const deleteCategory = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid category ID" });
    const [inUse, hasChildren] = await Promise.all([
      Product.countDocuments({ category: req.params.id }),
      Category.exists({ parent: req.params.id }),
    ]);
    if (inUse || hasChildren) {
      return res.status(409).json({ message: hasChildren
        ? "Move or delete this category's subcategories first."
        : `${inUse} product${inUse === 1 ? " uses" : "s use"} this category. Move or delete them first.` });
    }
    const category = await Category.findByIdAndDelete(req.params.id);
    if (!category) return res.status(404).json({ message: "Category not found" });
    if (category.imageUrl) await deleteFile(category.imageUrl);
    await logAudit(req, { action: "category_deleted", targetType: "category", targetId: category._id, targetLabel: category.name });
    return res.status(200).json({ message: "Category deleted" });
  } catch (err) {
    if (err.statusCode === 400) return res.status(400).json({ message: err.message });
    console.error("deleteCategory:", err);
    return res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  getProductsForReview,
  approveProduct,
  rejectProduct,
  getCategoriesAdmin,
  createCategory,
  updateCategory,
  deleteCategory,
};