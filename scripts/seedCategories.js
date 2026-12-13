// Run with: npm run seed:categories
// Safe to re-run: existing category images, active state and IDs are preserved.
require("dotenv").config();
const mongoose = require("mongoose");
const Category = require("../models/category");
const ConnectDB = require("../config/dbConfig");

const attr = (key, label, options, required = true) => ({ key, label, options, required });

const catalog = [
  { name: "Fashion", slug: "fashion", children: [
    { name: "Women's Clothing", slug: "womens-clothing", children: [
      { name: "Dresses", slug: "dresses", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL","One size"]),attr("color","Color",["Black","White","Brown","Blue","Red","Green","Pink","Beige","Other"])] },
      { name: "Tops & Blouses", slug: "tops-blouses", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL","One size"]),attr("color","Color",["Black","White","Brown","Blue","Red","Green","Pink","Beige","Other"])] },
      { name: "Shirts", slug: "womens-shirts", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",["Black","White","Brown","Blue","Red","Green","Other"])] },
      { name: "Trousers & Jeans", slug: "womens-trousers-jeans", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",["Black","Blue","Brown","Other"])] },
      { name: "Skirts", slug: "skirts", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",["Black","White","Brown","Blue","Other"])] },
      { name: "Traditional Wear", slug: "womens-traditional-wear", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL","Custom"]),attr("color","Color",[],false)] },
      { name: "Activewear", slug: "womens-activewear", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",[],false)] },
      { name: "Lingerie & Sleepwear", slug: "lingerie-sleepwear", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL","Cup size"]),attr("color","Color",[],false)] }
    ]},
    { name: "Men's Clothing", slug: "mens-clothing", children: [
      { name: "Shirts", slug: "mens-shirts", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",[],false)] },
      { name: "T-Shirts & Polos", slug: "mens-tshirts-polos", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",[],false)] },
      { name: "Trousers & Jeans", slug: "mens-trousers-jeans", attrs: [attr("size","Size",["28","30","32","34","36","38","40","42"]),attr("color","Color",[],false)] },
      { name: "Suits & Formal Wear", slug: "mens-suits-formal", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",[],false)] },
      { name: "Traditional Wear", slug: "mens-traditional-wear", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL","Custom"]),attr("color","Color",[],false)] },
      { name: "Shorts", slug: "mens-shorts", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",[],false)] }
    ]},
    { name: "Shoes", slug: "shoes", children: [
      { name: "Women's Shoes", slug: "womens-shoes", attrs: [attr("size","Shoe size",["36","37","38","39","40","41","42","43"]),attr("color","Color",[],false)] },
      { name: "Men's Shoes", slug: "mens-shoes", attrs: [attr("size","Shoe size",["39","40","41","42","43","44","45","46"]),attr("color","Color",[],false)] },
      { name: "Sneakers", slug: "sneakers", attrs: [attr("size","Shoe size",["36","37","38","39","40","41","42","43","44","45","46"]),attr("color","Color",[],false)] },
      { name: "Sandals & Slippers", slug: "sandals-slippers", attrs: [attr("size","Shoe size",["36","37","38","39","40","41","42","43","44","45"]),attr("color","Color",[],false)] }
    ]},
    { name: "Bags & Accessories", slug: "bags-accessories", children: [
      { name: "Handbags", slug: "handbags", attrs: [attr("color","Color",[],false)] },
      { name: "Backpacks", slug: "backpacks", attrs: [attr("color","Color",[],false)] },
      { name: "Watches", slug: "watches", attrs: [attr("strap_material","Strap material",["Leather","Metal","Silicone","Fabric"],false),attr("color","Color",[],false)] },
      { name: "Jewellery", slug: "jewellery", attrs: [attr("material","Material",["Gold","Silver","Stainless steel","Beads","Other"],false)] },
      { name: "Belts & Wallets", slug: "belts-wallets", attrs: [attr("color","Color",[],false)] }
    ]}
  ]},
  { name: "Phones & Electronics", slug: "phones-electronics", children: [
    { name: "Mobile Phones", slug: "mobile-phones", attrs: [attr("storage","Storage",["32GB","64GB","128GB","256GB","512GB","1TB"]),attr("color","Color",[],false)] },
    { name: "Tablets", slug: "tablets", attrs: [attr("storage","Storage",["32GB","64GB","128GB","256GB","512GB","1TB"]),attr("connectivity","Connectivity",["Wi-Fi","Wi-Fi + Cellular"],false)] },
    { name: "Phone Cases & Covers", slug: "phone-cases", attrs: [attr("model","Compatible model",[],false),attr("color","Color",[],false)] },
    { name: "Chargers & Cables", slug: "chargers-cables", attrs: [attr("connector","Connector",["USB-C","Lightning","Micro USB"],false)] },
    { name: "Power Banks", slug: "power-banks", attrs: [attr("capacity","Capacity",["5000mAh","10000mAh","20000mAh","30000mAh"],false)] },
    { name: "Audio & Headphones", slug: "audio-headphones", attrs: [attr("type","Type",["Wired","Wireless","Over-ear","In-ear"],false),attr("color","Color",[],false)] },
    { name: "Cameras", slug: "cameras", attrs: [attr("type","Camera type",["DSLR","Mirrorless","Compact","Action"],false)] },
    { name: "Televisions", slug: "televisions", attrs: [attr("screen_size","Screen size",["32 inch","40 inch","43 inch","50 inch","55 inch","65 inch","75 inch"]),attr("resolution","Resolution",["HD","Full HD","4K","8K"],false)]}
  ]},
  { name: "Computers & Office", slug: "computers-office", children: [
    { name: "Laptops", slug: "laptops", attrs: [attr("ram","RAM",["4GB","8GB","16GB","32GB","64GB"]),attr("storage","Storage",["128GB","256GB","512GB","1TB","2TB"]),attr("processor","Processor",[],false)] },
    { name: "Desktop Computers", slug: "desktop-computers", attrs: [attr("ram","RAM",["8GB","16GB","32GB","64GB"]),attr("storage","Storage",["256GB","512GB","1TB","2TB"]),attr("processor","Processor",[],false)] },
    { name: "Computer Accessories", slug: "computer-accessories", attrs: [attr("type","Accessory type",["Keyboard","Mouse","Monitor","Webcam","Other"],false)] },
    { name: "Printers & Scanners", slug: "printers-scanners", attrs: [attr("type","Type",["Inkjet","Laser","All-in-one"],false)] },
    { name: "Office Supplies", slug: "office-supplies" }
  ]},
  { name: "Home & Living", slug: "home-living", children: [
    { name: "Furniture", slug: "furniture", attrs: [attr("material","Material",[],false),attr("color","Color",[],false)] },
    { name: "Home Decor", slug: "home-decor", attrs: [attr("color","Color",[],false)] },
    { name: "Kitchen & Dining", slug: "kitchen-dining" },
    { name: "Bedding & Bath", slug: "bedding-bath", attrs: [attr("size","Size",["Single","Double","Queen","King"],false),attr("color","Color",[],false)] },
    { name: "Lighting", slug: "lighting" }
  ]},
  { name: "Beauty & Personal Care", slug: "beauty-personal-care", children: [
    { name: "Skincare", slug: "skincare" }, { name: "Makeup", slug: "makeup" },
    { name: "Haircare", slug: "haircare" }, { name: "Fragrance", slug: "fragrance" },
    { name: "Personal Care Appliances", slug: "personal-care-appliances" }
  ]},
  { name: "Sports & Outdoors", slug: "sports-outdoors", children: [
    { name: "Fitness Equipment", slug: "fitness-equipment" }, { name: "Sportswear", slug: "sportswear", attrs: [attr("size","Size",["XS","S","M","L","XL","XXL"]),attr("color","Color",[],false)] },
    { name: "Outdoor & Camping", slug: "outdoor-camping" }, { name: "Cycling", slug: "cycling" }
  ]},
  { name: "Baby, Kids & Toys", slug: "baby-kids-toys", children: [
    { name: "Baby Clothing", slug: "baby-clothing", attrs: [attr("size","Age / size",["Newborn","0-3 months","3-6 months","6-12 months","1-2 years","2-3 years"]),attr("color","Color",[],false)] },
    { name: "Kids Clothing", slug: "kids-clothing", attrs: [attr("size","Size",["2-3 years","3-4 years","5-6 years","7-8 years","9-10 years","11-12 years"]),attr("color","Color",[],false)] },
    { name: "Toys & Games", slug: "toys-games" }, { name: "Baby Essentials", slug: "baby-essentials" }
  ]},
  { name: "Food & Groceries", slug: "food-groceries", children: [
    { name: "Packaged Foods", slug: "packaged-foods" }, { name: "Drinks", slug: "drinks" },
    { name: "Fresh Produce", slug: "fresh-produce" }, { name: "Pantry Staples", slug: "pantry-staples" }
  ]},
  { name: "Automotive", slug: "automotive", children: [
    { name: "Car Parts", slug: "car-parts" }, { name: "Car Accessories", slug: "car-accessories" },
    { name: "Motorbike Accessories", slug: "motorbike-accessories" }
  ]},
  { name: "Books & Stationery", slug: "books-stationery", children: [
    { name: "Books", slug: "books" }, { name: "School Supplies", slug: "school-supplies" },
    { name: "Art & Craft", slug: "art-craft" }
  ]}
];

async function upsertNode(node, parentId = null, order = 0) {
  const values = {
    name: node.name,
    slug: node.slug,
    parent: parentId,
    sortOrder: order,
    variantAttributes: node.attrs || [],
    isActive: true,
  };

  // Keep the existing Electronics document (and its image/product references)
  // when migrating it to the broader Phones & Electronics department.
  let existing = await Category.findOne({ slug: node.slug }).select("_id").lean();
  if (!existing && node.slug === "phones-electronics") {
    existing = await Category.findOne({ slug: "electronics" }).select("_id").lean();
  }

  if (existing) {
    return Category.findByIdAndUpdate(
      existing._id,
      { $set: values },
      { new: true, runValidators: true }
    );
  }

  return Category.findOneAndUpdate(
    { slug: node.slug },
    { $set: values, $setOnInsert: { description: "", imageUrl: "" } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  );
}

function flattenChildren(nodes, result = []) {
  for (const node of nodes || []) {
    result.push(node);
    flattenChildren(node.children || [], result);
  }
  return result;
}

(async () => {
  try {
    await ConnectDB();
    await mongoose.connection.asPromise();
    for (let i = 0; i < catalog.length; i += 1) {\n      const department = await upsertNode(catalog[i], null, i + 1);\n      const children = flattenChildren(catalog[i].children || []);\n      for (let j = 0; j < children.length; j += 1) {\n        await upsertNode(children[j], department._id, j + 1);\n      }\n    }
    console.log("Global Lumora category catalog seeded successfully.");
  } catch (error) {
    console.error("Category seed failed:", error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
