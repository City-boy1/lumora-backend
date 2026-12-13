
const Category = require("../models/category");
const Product = require("../models/product");
const express = require('express')
const router = express.Router()

router.get("/",async (req, res) => {
  try {
    const categories = await Category.find({ isActive: true })
      .select("name slug description imageUrl sortOrder parent variantAttributes")
      .sort({ sortOrder: 1, name: 1 })
      .lean();

    res.set("Cache-Control", "public, max-age=60, s-maxage=60, stale-while-revalidate=120");
    const byId = new Map(categories.map((item) => [String(item._id), { ...item, children: [] }]));
    const roots = [];
    for (const item of byId.values()) {
      if (item.parent && byId.has(String(item.parent))) byId.get(String(item.parent)).children.push(item);
      else roots.push(item);
    }
    return res.status(200).json({ count: categories.length, categories, tree: roots });
  } catch (error) {
    console.error("Get categories error:", error);
    return res.status(500).json({
      message: "Unable to fetch categories",
    });
  }
});

module.exports = router;