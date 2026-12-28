import { defineDb, t, table } from "../src/index.js";
import type { DbOptions } from "../src/index.js";

/** users <- orders <- receipts, and orders.items[].productId -> products. */
export const makeDb = (options?: DbOptions) =>
  defineDb(
    {
      users: table(
        {
          name: t.string(),
          email: t.string().unique(),
          role: t.enum("admin", "customer").default("customer"),
          age: t.number().optional(),
          tags: t.array(t.string()).default([]),
          address: t.object({ city: t.string(), zip: t.string().optional() }).optional(),
        },
        { timestamps: true },
      ),
      products: table({ title: t.string(), price: t.number() }),
      orders: table({
        userId: t.ref("users"),
        status: t.enum("pending", "paid", "cancelled").default("pending"),
        total: t.number(),
        items: t.array(t.object({ productId: t.ref("products"), qty: t.number() })),
        createdAt: t.date().default(() => new Date()),
      }),
      receipts: table({ orderId: t.ref("orders"), amount: t.number(), no: t.string() }),
      messages: table({ from: t.ref("users"), to: t.ref("users"), text: t.string() }),
      categories: table({ title: t.string(), parentId: t.ref("categories").optional() }),
    },
    options,
  );

export type Shop = ReturnType<typeof makeDb>;

export async function seed(db: Shop) {
  const [asha, ben, chen] = (await db.users.insertMany([
    { name: "Asha", email: "asha@x.io", role: "admin", age: 31, tags: ["vip", "new"], address: { city: "Pune" } },
    { name: "Ben", email: "ben@x.io", age: 24, address: { city: "Delhi" } },
    { name: "Chen", email: "chen@x.io" },
  ])) as [any, any, any];
  const [pen, book] = (await db.products.insertMany([
    { title: "Pen", price: 10 },
    { title: "Book", price: 200 },
  ])) as [any, any];
  const orders = await db.orders.insertMany([
    { userId: asha._id, status: "paid", total: 210, items: [{ productId: pen._id, qty: 1 }, { productId: book._id, qty: 1 }], createdAt: "2026-01-05" },
    { userId: asha._id, status: "paid", total: 20, items: [{ productId: pen._id, qty: 2 }], createdAt: "2026-02-05" },
    { userId: asha._id, status: "cancelled", total: 400, items: [{ productId: book._id, qty: 2 }], createdAt: "2026-02-06" },
    { userId: ben._id, status: "paid", total: 200, items: [{ productId: book._id, qty: 1 }], createdAt: "2026-02-07" },
  ]);
  await db.receipts.insertMany([
    { orderId: orders[0]!._id, amount: 210, no: "R1" },
    { orderId: orders[1]!._id, amount: 20, no: "R2" },
    { orderId: orders[3]!._id, amount: 200, no: "R3" },
  ]);
  await db.messages.insert({ from: asha._id, to: ben._id, text: "hi" });
  const root = await db.categories.insert({ title: "All" });
  await db.categories.insert({ title: "Books", parentId: root._id });
  return { asha, ben, chen, pen, book, orders };
}
