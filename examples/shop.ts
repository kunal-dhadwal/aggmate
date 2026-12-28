// Run with: npm run example          (uses a temporary MongoDB)
//       or: MONGO_URI=... npm run example   (writes demo data to the "aggmate_demo" database)
import { MongoMemoryServer } from "mongodb-memory-server";
import { defineDb, t, table } from "../src/index.js";

// 1. Describe the tables once. t.ref() is what makes joins automatic.
const db = defineDb({
  users: table({ name: t.string(), email: t.string(), role: t.enum("admin", "customer").default("customer") }, { timestamps: true }),
  orders: table({ userId: t.ref("users"), total: t.number(), status: t.enum("pending", "paid").default("pending") }),
  receipts: table({ orderId: t.ref("orders"), no: t.string(), amount: t.number() }),
});

const server = process.env.MONGO_URI ? undefined : await MongoMemoryServer.create();
await db.connect(process.env.MONGO_URI ?? server!.getUri(), { dbName: "aggmate_demo" });
await db.createIndexes();

const asha = await db.users.insert({ name: "Asha", email: "asha@x.io" });
const order = await db.orders.insert({ userId: asha._id, total: 500, status: "paid" });
await db.orders.insert({ userId: asha._id, total: 90 });
await db.receipts.insert({ orderId: order._id, no: "R-1", amount: 500 });

// 2. Nested join: user -> orders -> receipts, returning only a few fields.
const query = db.users.agg()
  .match({ role: "customer" })
  .join("orders", (o) => o.match({ total: { gte: 100 } }).join("receipts"))
  .sort("-createdAt")
  .skipLimit({ skip: 0, limit: 10 })
  .pick("name", "orders.total", "orders.receipts.no");

console.log("Result:", JSON.stringify(await query.run(), null, 2));
console.log("Pipeline you did not have to write:", JSON.stringify(query.toPipeline(), null, 2));

// 3. Group.
console.log("By status:", await db.orders.agg().group("status", (g) => ({ sum: g.sum("total"), n: g.count() })).sort("status").run());

await db.close();
await server?.stop();
