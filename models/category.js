const mongoose = require("mongoose");

const variantAttributeSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true, lowercase: true, match: /^[a-z][a-z0-9_]*$/ },
  label: { type: String, required: true, trim: true, maxlength: 40 },
  options: { type: [String], default: [] },
  required: { type: Boolean, default: true },
}, { _id: false });

const categorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    parent: { type: mongoose.Schema.Types.ObjectId, ref: "Category", default: null, index: true },
    description: { type: String, default: "" },
    imageUrl: { type: String, default: "" },
    variantAttributes: { type: [variantAttributeSchema], default: [] },
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true }
);

categorySchema.index({ parent: 1, isActive: 1, sortOrder: 1, name: 1 });

module.exports = mongoose.model("Category", categorySchema);
