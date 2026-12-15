const mongoose = require("mongoose");

const productVariantSchema = new mongoose.Schema({
  // Legacy fields remain optional so existing inventory continues to work.
  color: { type: String, trim: true, default: "" },
  size: { type: String, trim: true, default: "" },
  attributes: { type: Map, of: String, default: {} },
  stock: { type: Number, required: true, default: 0, min: 0 },
  price: { type: Number, required: true, min: 0 },
  imageUrl: { type: String, default: "" },
  imageIndex: { type: Number, default: null, min: 0 },
});

const productSpecificationSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, trim: true, maxlength: 60 },
    value: { type: String, required: true, trim: true, maxlength: 180 },
  },
  { _id: false }
);

const productSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: "" },
    specifications: { type: [productSpecificationSchema], default: [], validate: [(items) => items.length <= 20, "A product can have up to 20 specifications"] },
    variants: { type: [productVariantSchema], validate: [(v) => v.length > 0, "At least one price and stock option is required"] },
    minPrice: { type: Number, default: 0, min: 0 },
    maxPrice: { type: Number, default: 0, min: 0 },
    totalStock: { type: Number, default: 0, min: 0 },
    imgUrl: { type: String, required: true },
    images: { type: [String], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reviewStatus: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
    rejectionReason: { type: String, default: null },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
    category: { type: mongoose.Schema.Types.ObjectId, ref: "Category", required: true },
    ratingAverage: { type: Number, default: 0, min: 0, max: 5 },
    ratingCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

productSchema.pre("validate", function syncVariantTotals(next) {
  const variants = this.variants || [];
  this.minPrice = variants.length ? Math.min(...variants.map((v) => Number(v.price) || 0)) : 0;
  this.maxPrice = variants.length ? Math.max(...variants.map((v) => Number(v.price) || 0)) : 0;
  this.totalStock = variants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0);
  next();
});

productSchema.index({ reviewStatus: 1, createdAt: -1, _id: -1 });
productSchema.index({ title: "text", description: "text", "variants.color": "text", "variants.size": "text" }, { name: "product_catalog_text" });
productSchema.index({ "variants.color": 1, "variants.size": 1 }, { name: "variant_color_size" });
productSchema.index({ reviewStatus: 1, category: 1, createdAt: -1, _id: -1 });
productSchema.index({ reviewStatus: 1, category: 1, minPrice: 1, _id: 1 });
productSchema.index({ reviewStatus: 1, ratingAverage: -1, ratingCount: -1, createdAt: -1 });
productSchema.index({ createdBy: 1, createdAt: -1 });
// Wildcard index supports category-defined option filters (size, storage, colour, etc.).
productSchema.index({ "variants.attributes.$**": 1 });

module.exports = mongoose.model("Product", productSchema);
