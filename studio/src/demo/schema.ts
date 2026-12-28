import { defineDb } from "../../../src/db.js";
import { t } from "../../../src/field.js";
import { table } from "../../../src/table.js";

/** The example shop shown in the public demo. */
export const demoTables = {
  users: table(
    {
      name: t.string(),
      email: t.string().unique(),
      role: t.enum("admin", "customer").default("customer"),
      address: t.object({ city: t.string(), pincode: t.string().optional() }),
    },
    { timestamps: true },
  ),
  categories: table({ title: t.string(), parentId: t.ref("categories").optional() }),
  products: table({ title: t.string(), price: t.number(), stock: t.number().default(0), categoryId: t.ref("categories") }),
  orders: table(
    {
      userId: t.ref("users"),
      status: t.enum("pending", "paid", "cancelled").default("pending"),
      items: t.array(t.object({ productId: t.ref("products"), qty: t.number(), price: t.number() })),
      total: t.number(),
      createdAt: t.date().default(() => new Date()),
    },
    { indexes: [{ fields: ["status", "-createdAt"] }] },
  ),
  receipts: table({ orderId: t.ref("orders"), no: t.string().unique(), amount: t.number() }),
  reviews: table({ productId: t.ref("products"), userId: t.ref("users"), stars: t.number(), text: t.string() }),
};

export const demoDb = () => defineDb(demoTables);
