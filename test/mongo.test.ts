import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ValidationError } from "../src/index.js";
import { makeDb, seed } from "./shop.js";

let server: MongoMemoryServer;
const db = makeDb();
let ids: Awaited<ReturnType<typeof seed>>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await db.connect(server.getUri(), { dbName: "shop" });
  await db.createIndexes();
  ids = await seed(db);
});
afterAll(async () => {
  await db.close();
  await server?.stop();
});

describe("joins", () => {
  it("nested: user -> orders -> receipts, with only the picked fields", async () => {
    const rows = await db.users.agg()
      .match({ name: "Asha" })
      .join("orders", (o) => o.match({ status: "paid" }).sort("-total").join("receipts"))
      .pick("name", "orders.total", "orders.receipts.no")
      .run();
    expect(rows).toEqual([
      { name: "Asha", orders: [{ total: 210, receipts: [{ no: "R1" }] }, { total: 20, receipts: [{ no: "R2" }] }] },
    ]);
  });

  it("one by one: several tables on the same level", async () => {
    const rows = await db.orders.agg()
      .match({ total: 210 })
      .join("users", { as: "user" })
      .join("products", (p) => p.sort("title"))
      .join("receipts", { one: true, as: "receipt" })
      .pick("total", "user.name", "products.title", "receipt.no")
      .run();
    expect(rows).toEqual([
      { total: 210, user: { name: "Asha" }, products: [{ title: "Book" }, { title: "Pen" }], receipt: { no: "R1" } },
    ]);
  });

  it("missing match is null, or drops the row when required", async () => {
    const q = db.orders.agg().match({ total: 400 });
    expect(await q.join("receipts", { one: true }).pick("receipts.no").run()).toEqual([{ receipts: null }]);
    // Reading the join before the pick prevents selecting inside it; null must survive that too.
    expect(await q.join("receipts", { one: true }).match({ "receipts.amount": null }).pick("receipts.no").run()).toEqual([{ receipts: null }]);
    expect(await q.join("receipts", { one: true, required: true }).run()).toEqual([]);
    expect(await q.join("receipts", { required: true }).count()).toBe(0);
    expect(await q.join("receipts").count()).toBe(1);
  });

  it("works after picking away the join key, and with limits per parent", async () => {
    const rows = await db.users.agg().pick("name").sort("name").join("orders", (o) => o.sort("-total").limit(1).pick("total")).run();
    expect(rows).toEqual([
      { name: "Asha", orders: [{ total: 400 }] },
      { name: "Ben", orders: [{ total: 200 }] },
      { name: "Chen", orders: [] },
    ]);
  });

  it("chooses between relations with via, also within one table", async () => {
    const [m] = await db.messages.agg().join("users", { via: "from", as: "sender" }).join("users", { via: "to", as: "receiver" }).run();
    expect([m!.sender?.name, m!.receiver?.name]).toEqual(["Asha", "Ben"]);
    const cats = await db.categories.agg().sort("title")
      .join("categories", { via: "parentId", as: "parent" })
      .join("categories", { via: "categories.parentId", as: "children" })
      .pick("title", "parent.title", "children.title").run();
    expect(cats).toEqual([
      { title: "All", parent: null, children: [{ title: "Books" }] },
      { title: "Books", parent: { title: "All" }, children: [] },
    ]);
  });
});

describe("group and unwind", () => {
  it("groups by field, month and over everything", async () => {
    const paid = db.orders.agg().match({ status: "paid" });
    expect(await paid.group("userId", (g) => ({ spent: g.sum("total"), n: g.count() })).join("users").sort("-spent").pick("spent", "n", "users.name").run())
      .toEqual([{ spent: 230, n: 2, users: { name: "Asha" } }, { spent: 200, n: 1, users: { name: "Ben" } }]);
    expect(await paid.group("createdAt:month", (g) => ({ total: g.sum("total") })).sort("createdAt").run())
      .toEqual([{ createdAt: "2026-01", total: 210 }, { createdAt: "2026-02", total: 220 }]);
    expect(await paid.group(null, (g) => ({ avg: g.avg("total"), max: g.max("total") })).run()).toEqual([{ avg: 430 / 3, max: 210 }]);
    expect(await db.orders.agg().group("_id").count()).toBe(4);
    expect((await db.orders.agg().group("_id").run())[0]).toHaveProperty("_id");
  });

  it("best sellers through a list", async () => {
    const rows = await db.orders.agg().unwind("items")
      .group("items.productId", (g) => ({ sold: g.sum("items.qty") })).sort("-sold").limit(1).run();
    expect(rows[0]!.sold).toBe(4);
    expect(String(rows[0]!.productId)).toBe(String(ids.book._id));

    // The key was items.productId and is now productId; its relation must survive, even a second group.
    const named = await db.orders.agg().unwind("items")
      .group(["items.productId", "status"], (g) => ({ sold: g.sum("items.qty") }))
      .group("productId", (g) => ({ sold: g.sum("sold") }))
      .sort("-sold").join("products", { as: "product", one: true }).pick("sold", "product.title").run();
    expect(named).toEqual([{ sold: 4, product: { title: "Book" } }, { sold: 3, product: { title: "Pen" } }]);
  });

  it("groups several keys and unwinds joined lists", async () => {
    const rows = await db.users.agg().join("orders").unwind("orders")
      .group(["name", "orders.status"], (g) => ({ n: g.count() })).sort("name", "status").run();
    expect(rows).toEqual([
      { name: "Asha", status: "cancelled", n: 1 },
      { name: "Asha", status: "paid", n: 2 },
      { name: "Ben", status: "paid", n: 1 },
    ]);
  });
});

describe("reading", () => {
  it("paginates, streams, sets, omits and runs raw stages", async () => {
    const page = await db.users.agg().join("orders").sort("name").pick("name").paginate({ page: 2, limit: 2 });
    expect(page).toEqual({ data: [{ name: "Chen" }], total: 3, page: 2, limit: 2, pages: 2, hasNext: false });
    const names: string[] = [];
    for await (const u of db.users.agg().sort("-name").stream()) names.push(u.name);
    expect(names).toEqual(["Chen", "Ben", "Asha"]);
    const [p] = await db.products.agg().match({ title: "Pen" }).set<{ half: number }>({ half: { $divide: ["$price", 2] } }).omit("_id", "price").run();
    expect(p).toEqual({ title: "Pen", half: 5 });
    expect(await db.users.agg().raw({ $sortByCount: "$role" }).run()).toEqual([{ _id: "customer", count: 2 }, { _id: "admin", count: 1 }]);
  });

  it("explain names the index and warns about scans", async () => {
    const good = await db.users.find({ email: "asha@x.io" }).join("orders").explain();
    expect(good.indexes).toEqual(expect.arrayContaining(["email_1", "userId_1"]));
    expect(good.warnings).toEqual([]);
    const bad = await db.users.find({ age: 24 }).explain();
    expect(bad.warnings[0]).toContain("Full collection scan");
  });
});

describe("cache and slow queries", () => {
  it("serves repeats from memory until a write, and hands out copies", async () => {
    let queries = 0;
    const cached = makeDb({ slowMs: 0, onSlow: () => queries++ }).use(db.mongo);
    const q = cached.products.agg().sort("title").cache(60);
    const first = await q.run();
    first[0]!.title = "changed by caller";
    expect((await q.run())[0]!.title).toBe("Book");
    expect(queries).toBe(1);
    const extra = await cached.products.insert({ title: "Zip", price: 1 });
    expect(await q.run()).toHaveLength(3);
    expect(queries).toBe(2);
    await cached.products.deleteById(extra._id);

    const joined = cached.orders.agg().join("receipts").cache(60);
    await joined.run();
    await cached.receipts.updateMany({ no: "R1" }, { set: { amount: 210 } });
    await joined.run();
    expect(queries).toBe(4);
  });
});

describe("writes", () => {
  it("validates everything at once and fills defaults", async () => {
    const error = await db.users.insert({ name: 5, emial: "x" } as any).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues.map((i: any) => i.path)).toEqual(["name", "email", "emial"]);
    const u = await db.users.insert({ name: "Dev", email: "dev@x.io" });
    expect(u).toMatchObject({ role: "customer", tags: [] });
    expect(u.createdAt).toBeInstanceOf(Date);

    const updated = await db.users.updateById(String(u._id), {
      set: { "address.city": "Goa" }, inc: { age: 3 }, push: { tags: ["a", "b", "a"] },
    }).catch((e) => e);
    expect(updated).toMatchObject({ age: 3, tags: ["a", "b", "a"], address: { city: "Goa" } });
    expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(u.updatedAt.getTime());
    expect((await db.users.updateById(u._id, { pull: { tags: "a" }, unset: ["age"] }))!.tags).toEqual(["b"]);
    await expect(db.users.updateById(u._id, { set: { role: "root" as any } })).rejects.toThrow("admin | customer");
    await expect(db.users.updateById(u._id, { unset: ["name"] })).rejects.toThrow("required");
    await expect(db.users.deleteMany({ _id: undefined as any })).rejects.toThrow("undefined");
    expect(await db.users.deleteById(u._id)).toBe(true);
    expect(await db.users.findById(u._id)).toBeNull();
    expect(await db.users.count()).toBe(3);
  });
});
