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
