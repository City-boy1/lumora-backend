t.unavailable = false;
      subtotalCents += Math.round(out.unitPrice * 100) * out.quantity;
    }

    const owner = String(p.createdBy);
    if (!byOwner.has(owner)) byOwner.set(owner, []);
    byOwner.get(owner).push(out);
  }

  // Suggestions: same category as what is in the cart first, then the newest; never what is already
  // in the cart, never a hidden seller, never sold out.
  const baseFilter = {
    _id: { $nin: cartIds },
    reviewStatus: "approved",
    createdBy: { $nin: [...hidden] },
    variants: { $elemMatch: { stock: { $gt: 0 } } },
  };
  const pick = "title imgUrl variants ratingAverage ratingCount category createdBy";
  let suggestions = [];
  if (categoryIds.size) {
    suggestions = await Product()
      .find({ ...baseFilter, category: { $in: [...categoryIds] } })
      .select(pick).sort({ createdAt: -1, _id: -1 }).limit(SUGGESTION_COUNT).populate("category", "name slug").lean();
  }
  if (suggestions.length < SUGGESTION_COUNT) {
    const more = await Product()
      .find({ ...baseFilter, _id: { $nin: [...cartIds, ...suggestions.map((s) => s._id)] } })
      .select(pick).sort({ createdAt: -1, _id: -1 }).limit(SUGGESTION_COUNT - suggestions.length).populate("category", "name slug").lean();
    suggestions = suggestions.concat(more);
  }

  // Store and seller names for every owner involved, in two queries.
  const ownerIds = [...new Set([...byOwner.keys(), ...suggestions.map((s) => String(s.createdBy))])];
  const [stores, users] = ownerIds.length
    ? await Promise.all([
        Store.find({ owner: { $in: ownerIds } }).select("name logo owner").lean(),
        User().find({ _id: { $in: ownerIds } }).select("name").lean(),
      ])
    : [[], []];
  const storeByOwner = new Map(stores.map((s) => [String(s.owner), s]));
  const userById = new Map(users.map((u) => [String(u._id), u]));
  // The store page also answers to an owner id, so a seller with no Store document still links somewhere.
  const storeInfo = (owner) => {
    const s = storeByOwner.get(owner);
    return { _id: s?._id || owner, name: s?.name || userById.get(owner)?.name || "Seller", logo: s?.logo || "" };
  };

  const groups = [...byOwner.entries()].map(([owner, ls]) => ({
    store: storeInfo(owner),
    seller: { name: userById.get(owner)?.name || "" },
    lines: ls,
  }));
  if (unavailable.length) {
    groups.push({ store: { _id: "unavailable", name: "Unavailable items", logo: "" }, seller: { name: "" }, lines: unavailable });
  }

  res.json({
    groups,
    suggestions: suggestions.map((p) => ({
      _id: p._id,
      title: p.title,
      imgUrl: p.imgUrl,
      variants: (p.variants || []).map((v) => ({ _id: v._id, color: v.color, size: v.size, attributes: plainAttributes(v.attributes), stock: v.stock, price: v.price })),
      ratingAverage: p.ratingAverage || 0,
      ratingCount: p.ratingCount || 0,
      category: p.category || null,
      store: storeInfo(String(p.createdBy)),
    })),
    subtotal: subtotalCents / 100,
  });
});