import { defineDb, t, table } from "aggmate";

// The seed script empties this database, so the name is fixed on purpose.
const DB_NAME = "aggmate_sample";
const MONGO_URI = process.env.MONGO_URI ?? "mongodb://127.0.0.1:27017";

export const db = defineDb(
  {
    users: table({ name: t.string(), email: t.string().unique(), city: t.string().index() }, { timestamps: true }),
    categories: table({ title: t.string() }),
    products: table({ title: t.string(), price: t.number(), categoryId: t.ref("categories") }),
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
  },
  { slowMs: 200 },
);

export const connect = () => db.connect(MONGO_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 5000 });
