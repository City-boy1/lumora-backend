const test = require("node:test");
const assert = require("node:assert/strict");
const { subtractPurchasedCartLines } = require("../utils/cartCleanup");

test("removes only the quantities purchased for the matching product variant", () => {
  const result = subtractPurchasedCartLines([
    { productId: "p1", variantId: "v1", quantity: 4, color: "Blue" },
    { productId: "p1", variantId: "v2", quantity: 2, color: "Red" },
    { productId: "p2", variantId: "v3", quantity: 1 },
  ], [
    { items: [{ product: "p1", variant: "v1", quantity: 2 }] },
  ]);
  assert.deepEqual(result, [
    { productId: "p1", variantId: "v1", quantity: 2, color: "Blue" },
    { productId: "p1", variantId: "v2", quantity: 2, color: "Red" },
    { productId: "p2", variantId: "v3", quantity: 1 },
  ]);
});

test("removes fully purchased lines and handles multiple seller allocations", () => {
  const result = subtractPurchasedCartLines([
    { productId: "p1", variantId: "v1", quantity: 2 },
    { productId: "p2", variantId: "v2", quantity: 3 },
  ], [
    { items: [{ product: "p1", variant: "v1", quantity: 2 }] },
    { items: [{ product: "p2", variant: "v2", quantity: 1 }] },
    { items: [{ product: "p2", variant: "v2", quantity: 1 }] },
  ]);
  assert.deepEqual(result, [{ productId: "p2", variantId: "v2", quantity: 1 }]);
});

test("does not remove unrelated or unmatched variants", () => {
  const lines = [{ productId: "p1", variantId: "v2", quantity: 3 }];
  assert.deepEqual(subtractPurchasedCartLines(lines, [
    { items: [{ product: "p1", variant: "v1", quantity: 3 }] },
  ]), lines);
});
