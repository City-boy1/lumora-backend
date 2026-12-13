const test = require("node:test");
const assert = require("node:assert/strict");
const Product = require("../models/product");
const { parseVariants } = require("../controllers/productControllers");

test("product schema stores a gallery and optional image on each variant", () => {
  assert.ok(Product.schema.path("images"));
  const variantSchema = Product.schema.path("variants").schema;
  assert.ok(variantSchema.path("imageUrl"));
  assert.ok(variantSchema.path("imageIndex"));
});

test("variant parser preserves valid gallery image indexes", () => {
  const result = parseVariants([{ color: "Black", size: "M", price: 120, stock: 4, imageIndex: 2 }]);
  assert.equal(result.error, undefined);
  assert.equal(result.variants[0].imageIndex, 2);
});

test("variant parser accepts no assigned image and rejects invalid image indexes", () => {
  const result = parseVariants([{ color: "Default", size: "One size", price: 10, stock: 1 }]);
  assert.equal(result.variants[0].imageIndex, null);
  assert.match(parseVariants([{ color: "Black", size: "M", price: 10, stock: 1, imageIndex: -1 }]).error, /image/);
  assert.match(parseVariants([{ color: "Black", size: "M", price: 10, stock: 1, imageIndex: "not-an-index" }]).error, /image/);
});

test("category-defined variants require the configured attributes", () => {
  const definitions = [
    { key: "size", label: "Size", options: ["S", "M", "L"], required: true },
    { key: "color", label: "Color", options: ["Black", "White"], required: false },
  ];
  assert.match(parseVariants([{ attributes: { color: "Black" }, price: 20, stock: 2 }], definitions).error, /Size/);
  const valid = parseVariants([{ attributes: { size: "M", color: "Black", ignored: "value" }, price: 20, stock: 2 }], definitions);
  assert.equal(valid.error, undefined);
  assert.deepEqual(valid.variants[0].attributes, { size: "M", color: "Black" });
});

test("category-defined variants reject values outside the administrator options", () => {
  const definitions = [{ key: "storage", label: "Storage", options: ["128GB", "256GB"], required: true }];
  assert.match(parseVariants([{ attributes: { storage: "2TB" }, price: 100, stock: 1 }], definitions).error, /valid Storage/);
});

test("category-defined optional attributes may be omitted", () => {
  const definitions = [
    { key: "storage", label: "Storage", options: ["128GB", "256GB"], required: true },
    { key: "color", label: "Color", options: [], required: false },
  ];
  const result = parseVariants([{ attributes: { storage: "128GB" }, price: 100, stock: 1 }], definitions);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.variants[0].attributes, { storage: "128GB" });
});
