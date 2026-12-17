function subtractPurchasedCartLines(cartLines, subOrders) {
  const remaining = new Map();
  for (const sub of subOrders || []) for (const item of (sub.items || [])) {
    const key = String(item.product) + ":" + String(item.variant || "");
    remaining.set(key, (remaining.get(key) || 0) + Math.max(0, Number(item.quantity) || 0));
  }

  const lines = [];
  for (const line of cartLines || []) {
    const key = String(line.productId) + ":" + String(line.variantId || "");
    const quantity = Math.max(0, Number(line.quantity) || 0);
    const remove = Math.min(quantity, remaining.get(key) || 0);
    const left = Math.max(0, quantity - remove);
    remaining.set(key, Math.max(0, (remaining.get(key) || 0) - remove));
    if (left > 0) lines.push({ ...line, quantity: left });
  }
  return lines;
}

module.exports = { subtractPurchasedCartLines };
