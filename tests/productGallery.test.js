const test = require("node:test");
const assert = require("node:assert/strict");
const Product = require("../models/product");
const { parseVariants, parseSpecifications } = require("../controllers/productControllers");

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


test("product schema stores optional product specifications", () => {
  assert.ok(Product.schema.path("specifications"));
  const specificationSchema = Product.schema.path("specifications").schema;
  assert.ok(specificationSchema.path("label"));
  assert.ok(specificationSchema.path("value"));
});

test("specification parser trims valid names and values and ignores blank rows", () => {
  const result = parseSpecifications(JSON.stringify([
    { label: " Material ", value: " Genuine leather " },
    { label: "", value: "" },
  ]));
  assert.equal(result.error, undefined);
  assert.deepEqual(result.specifications, [{ label: "Material", value: "Genuine leather" }]);
});

test("specification parser rejects incomplete and duplicate entries", () => {
  assert.match(parseSpecifications([{ label: "Material", value: "" }]).error, /both the name and value/);
  assert.match(parseSpecifications([{ label: "Material", value: "Cotton" }, { label: "material", value: "Linen" }]).error, /unique/);
});

test("specification parser enforces the 20-item limit and safe field lengths", () => {
  const tooMany = Array.from({ length: 21 }, (_, index) => ({ label: `Spec ${index}`, value: "Value" }));
  assert.match(parseSpecifications(tooMany).error, /20/);
  const result = parseSpecifications([{ label: "L".repeat(100), value: "V".repeat(200) }]);
  assert.equal(result.specifications[0].label.length, 60);
  assert.equal(result.specifications[0].value.length, 180);
});

test("variant parser accepts valid integer and decimal prices including zero", () => {
  for (const price of [0, "0", 10, "10.50", 999.99]) {
    const result = parseVariants([{ color: "Default", size: "One size", price, stock: 0 }]);
    assert.equal(result.error, undefined, String(price));
    assert.equal(result.variants[0].price, Number(price));
  }
});

test("variant parser rejects blank, negative, non-finite and non-numeric prices", () => {
  for (const price of ["", "   ", -0.01, "-1", "NaN", "Infinity", "not-a-price", null, undefined]) {
    const result = parseVariants([{ color: "Default", size: "One size", price, stock: 1 }]);
    assert.match(result.error, /valid price/, String(price));
  }
});

test("variant parser rejects fractional or negative stock but accepts zero stock", () => {
  assert.equal(parseVariants([{ price: 12.5, stock: 0 }]).error, undefined);
  for (const stock of ["", "   ", -1, 1.5, "1.2", "NaN"]) {
    assert.match(parseVariants([{ price: 12.5, stock }]).error, /whole-number stock/);
  }
});


test("product validation derives min price, max price and total stock without database access", async () => {
  const product = new Product({
    title: "Test product",
    description: "Validation hook test",
    imgUrl: "https://example.com/product.jpg",
    createdBy: new (require("mongoose").Types.ObjectId)(),
    category: new (require("mongoose").Types.ObjectId)(),
    variants: [
      { color: "Black", size: "M", price: 20.5, stock: 3 },
      { color: "White", size: "L", price: 35, stock: 2 },
    ],
  });

  await product.validate();
  assert.equal(product.minPrice, 20.5);
  assert.equal(product.maxPrice, 35);
  assert.equal(product.totalStock, 5);
});
