import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { type ResultOf, defineDb, t, table } from "../src/index.js";
import { compile } from "../src/stages.js";

const db = defineDb({
  users: table({ name: t.string(), city: t.string(), age: t.number().optional() }),
  orders: table({
    userId: t.ref("users"),
    code: t.string(),
    status: t.enum("paid", "pending"),
    total: t.number(),
    note: t.string().optional(),
    items: t.array(t.object({ name: t.string(), qty: t.number(), price: t.number() })),
    at: t.date(),
  }),
  oldOrders: table({ code: t.string(), total: t.number() }),
  folders: table({ name: t.string(), parentId: t.ref("folders").optional() }),
  shops: table({ name: t.string().text(), about: t.string().text(), location: t.point(), open: t.boolean() }),
  sales: table({ day: t.date(), amount: t.number() }),
  report: table({ _id: t.string(), city: t.string(), count: t.number() }),
});
let server: MongoMemoryServer;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await db.connect(server.getUri(), { dbName: "stages" });
  await db.createIndexes();
  const [a, b, c] = await db.users.insertMany([
    { name: "Asha", city: "Pune", age: 30 }, { name: "Ben", city: "Delhi", age: 20 }, { name: "Chen", city: "Pune" },
  ]) as [any, any, any];
  const item = (name: string, qty: number, price: number) => ({ name, qty, price });
  await db.orders.insertMany([
    { userId: a._id, code: "A1", status: "paid", total: 50, note: "gift", items: [item("pen", 5, 10)], at: "2026-01-01T20:00:00Z" },
    { userId: a._id, code: "A2", status: "pending", total: 150, items: [item("pen", 5, 10), item("bag", 1, 100)], at: "2026-01-02" },
    { userId: b._id, code: "B1", status: "paid", total: 150, items: [item("bag", 1, 150)], at: "2026-01-03" },
    { userId: b._id, code: "B2", status: "paid", total: 900, note: "GIFT wrap", items: [], at: "2026-02-04" },
    { userId: c._id, code: "C1", status: "pending", total: 0, items: [item("pin", 1, 0)], at: "2026-02-05" },
  ]);
  await db.oldOrders.insertMany([{ code: "A1", total: 1 }, { code: "Z9", total: 2 }]);
  const root = await db.folders.insert({ name: "root" });
  const mid = await db.folders.insert({ name: "mid", parentId: root._id });
  await db.folders.insert({ name: "leaf", parentId: mid._id });
  await db.shops.insertMany([
    { name: "Red Shoes", about: "running shoes", location: [73.85, 18.52], open: true },
    { name: "Blue Bags", about: "red bags", location: [73.86, 18.53], open: true },
    { name: "Far Store", about: "books", location: [77.2, 28.6], open: false },
  ]);
  await db.sales.insertMany([{ day: "2026-01-01", amount: 10 }, { day: "2026-01-04", amount: 40 }]);
});
afterAll(async () => {
  await db.close();
  await server?.stop();
});

const orders = () => db.orders.agg();

describe("buckets and groups", () => {
  it("bucket, with and without other", async () => {
    const q = orders().bucket("total", [0, 100, 500], (g) => ({ n: g.count(), codes: g.list("code") }));
    expectTypeOf<ResultOf<typeof q>>().toEqualTypeOf<{ from: number; n: number; codes: string[] }>();
    expect(await q.run()).toEqual([{ from: 0, n: 2, codes: ["A1", "C1"] }, { from: 100, n: 2, codes: ["A2", "B1"] }]);
    expect(await orders().bucket("total", [0, 100], undefined, { other: "more" }).run()).toEqual([{ from: 0, count: 2 }, { from: "more", count: 3 }]);
    expect(await orders().bucket("at", ["2026-01-01", "2026-02-01"]).run()).toEqual([{ from: new Date("2026-01-01"), count: 3 }]);
    expect(() => orders().bucket("total", [5, 1])).toThrow("small to large");
  });

  it("bucketAuto, countBy and sample", async () => {
    expect(await orders().bucketAuto("total", 2).run()).toEqual([{ from: 0, to: 900, count: 4 }, { from: 900, to: 900, count: 1 }]);
    expect(await db.users.agg().countBy("city").run()).toEqual([{ city: "Pune", count: 2 }, { city: "Delhi", count: 1 }]);
    expect(await db.users.agg().sample(2).run()).toHaveLength(2);
  });

  it("group on group, and _id", async () => {
    const rows = await orders().group(["userId", "status"], (g) => ({ sum: g.sum("total") }))
      .group("status", (g) => ({ users: g.count(), best: g.max("sum") })).sort("status").run();
    expect(rows).toEqual([{ status: "paid", users: 2, best: 1050 }, { status: "pending", users: 2, best: 150 }]);
    expect(await orders().group("_id", (g) => ({ n: g.count() })).count()).toBe(5);
  });

  it("conditional, computed and top calculations", async () => {
    const q = orders().group(null, (g) => ({
      paid: g.count({ status: "paid" }), big: g.sum("total", { total: { gt: 100 } }), mean: g.avg("total", { status: "paid" }),
      double: g.sum((e) => e.multiply("total", 2)), mid: g.median("total"), dev: g.stdDev("total"),
      top: g.top(2, "-total", ["code", "total"]),
    }));
    expectTypeOf<ResultOf<typeof q>["top"]>().toEqualTypeOf<{ code: string; total: number }[]>();
    const [r] = await q.run();
    expect(r).toMatchObject({ paid: 3, big: 1200, double: 2500, mid: 150, top: [{ code: "B2", total: 900 }, { total: 150 }] });
    expect(r!.mean).toBeCloseTo(1100 / 3);
    expect(r!.dev).toBeGreaterThan(0);
  });

  it("date groups follow the timezone", async () => {
    const first = orders().match({ code: "A1" });
    expect(await first.group("at:day").run()).toEqual([{ at: "2026-01-01" }]);
    expect(await first.group("at:day", undefined, { timezone: "Asia/Kolkata" }).run()).toEqual([{ at: "2026-01-02" }]);
    expect(await first.group("at:week").run()).toEqual([{ at: "2026-W01" }]);
  });
});

describe("several sources", () => {
  it("facet returns independent results", async () => {
    const q = orders().match({ total: { gt: 0 } }).facet({
      byStatus: (f) => f.countBy("status"),
      newest: (f) => f.sort("-at").limit(1).join("users", { as: "user" }).pick("code", "user.name"),
      total: (f) => f.group(null, (g) => ({ sum: g.sum("total") })),
    });
    expectTypeOf<ResultOf<typeof q>["newest"]>().toEqualTypeOf<{ code: string; user: { name: string } | null }[]>();
    expect(await q.first()).toEqual({
      byStatus: [{ status: "paid", count: 3 }, { status: "pending", count: 1 }],
      newest: [{ code: "B2", user: { name: "Ben" } }],
      total: [{ sum: 1250 }],
    });
  });

  it("union and joinOn", async () => {
    const rows = await orders().match({ code: "A1" }).pick("code", "total").union("oldOrders", (o) => o.pick("code", "total")).sort("code", "total").run();
    expect(rows).toEqual([{ code: "A1", total: 1 }, { code: "A1", total: 50 }, { code: "Z9", total: 2 }]);
    const joined = await orders().match({ total: 50 }).joinOn("oldOrders", { local: "code", foreign: "code" }, (o) => o.pick("total"), { as: "old", one: true }).pick("old.total").run();
    expect(joined).toEqual([{ old: { total: 1 } }]);
    expect(() => orders().joinOn("oldOrders", { local: "code", foreign: "cod" as any })).toThrow('Did you mean "code"?');
  });

  it("trees in both directions", async () => {
    const [leaf] = await db.folders.agg().match({ name: "leaf" }).ancestors().run();
    expect(leaf!.ancestors.sort((a, b) => a.depth - b.depth).map((f) => [f.name, f.depth])).toEqual([["mid", 0], ["root", 1]]);
    const [root] = await db.folders.agg().match({ name: "root" }).descendants({ as: "below", maxDepth: 0 }).run();
    expect(root!.below.map((f) => f.name)).toEqual(["mid"]);
    expect(() => db.users.agg().ancestors()).toThrow("no t.ref() to itself");
  });

  it("saveTo replaces or updates a table and refreshes the cache", async () => {
    const cached = db.report.agg().sort("_id").cache(60);
    expect(await cached.run()).toEqual([]);
    const cities = db.users.agg().countBy("city").set((e) => ({ _id: e.field("city") }));
    await cities.saveTo("report", { mode: "replaceAll" });
    expect(await cached.run()).toEqual([{ _id: "Delhi", city: "Delhi", count: 1 }, { _id: "Pune", city: "Pune", count: 2 }]);
    await cities.match({ city: "Pune" }).set((e) => ({ count: e.value(9) })).saveTo("report", { mode: "upsert" });
    expect((await cached.run()).map((r) => r.count)).toEqual([1, 9]);
  });
});

describe("rows", () => {
  it("window: ranks, running totals and neighbours", async () => {
    const q = orders().window({ by: "userId", sort: "at" }, (w) => ({ soFar: w.sum("total", "running"), n: w.rowNumber(), before: w.shift("total", -1) }))
      .match({ code: { in: ["A2", "B2"] } }).sort("code").pick("code", "soFar", "n", "before");
    expectTypeOf<ResultOf<typeof q>>().toEqualTypeOf<{ code: string; soFar: number; n: number; before: number | null }[][number]>();
    expect(await q.run()).toEqual([{ code: "A2", soFar: 200, n: 2, before: 50 }, { code: "B2", soFar: 1050, n: 2, before: 150 }]);
    const ranks = await orders().window({ sort: "-total" }, (w) => ({ r: w.rank(), d: w.denseRank(), all: w.count(), avg: w.avg("total", [-1, 0]) })).sort("-total", "code").pick("r", "d", "all").run();
    expect(ranks.map((x) => [x.r, x.d, x.all])).toEqual([[1, 1, 5], [2, 2, 5], [2, 2, 5], [4, 3, 5], [5, 4, 5]]);
    expect(() => orders().window({}, (w) => ({ r: w.rank() }))).toThrow("needs { sort }");
  });

  it("densify and fill", async () => {
    const rows = await db.sales.agg().pick("day", "amount").densify("day", { step: 1, unit: "day" })
      .fill({ sort: "day", fields: { amount: "linear" } }).sort("day").run();
    expect(rows.map((r) => r.amount)).toEqual([10, 20, 30, 40]);
    const zero = await db.sales.agg().densify("day", { step: 1, unit: "day" }).fill({ fields: { amount: { value: 0 } } }).sort("day").run();
    expect(zero.map((r) => r.amount)).toEqual([10, 0, 0, 40]);
  });

  it("unwind with position, then replaceRoot", async () => {
    const rows = await orders().match({ code: "A2" }).unwind("items", { index: "pos" }).sort("pos").pick("items.name", "pos").run();
    expect(rows).toEqual([{ items: { name: "pen" }, pos: 0 }, { items: { name: "bag" }, pos: 1 }]);
    const items = orders().unwind("items").replaceRoot("items").match({ qty: { gt: 1 } }).pick("name");
    expectTypeOf<ResultOf<typeof items>>().toEqualTypeOf<{ name: string }>();
    expect(await items.run()).toEqual([{ name: "pen" }, { name: "pen" }]);
  });
});

describe("search and places", () => {
  it("text search", async () => {
    const rows = await db.shops.agg().match({ open: true }).search("red").sort("-score").run();
    expect(rows.map((r) => r.name).sort()).toEqual(["Blue Bags", "Red Shoes"]);
    expect(rows[0]!.score).toBeGreaterThan(0);
    expect(() => db.shops.agg().limit(1).search("x")).toThrow("must come first");
  });
  it("near", async () => {
    const rows = await db.shops.agg().match({ open: true }).near("location", [73.85, 18.52], { maxMeters: 5000 }).run();
    expect(rows.map((r) => r.name)).toEqual(["Red Shoes", "Blue Bags"]);
    expect(rows[1]!.distance).toBeGreaterThan(1000);
    await expect(db.shops.insert({ name: "x", about: "x", open: true, location: [200, 0] })).rejects.toThrow("[longitude, latitude]");
  });
});

describe("calculations", () => {
  it("compute numbers, text, dates, lists and choices", async () => {
    const q = orders().match({ code: ["A2", "B2"] }).sort("code").set((e) => ({
      lines: e.sumOf("items", (i) => i.multiply("price", "qty")),
      per: e.round(e.divide("total", e.size("items")), 1),
      label: e.concat(e.upper("code"), e.value("/"), "note"),
      size: e.if({ total: { gte: 500 } }, e.value("big"), e.value("small")),
      level: e.switch([[{ total: { lt: 100 } }, 1], [{ total: { lt: 500 } }, 2]], 3),
      pens: e.size(e.filter("items", { name: "pen" })),
      month: e.dateText("at", "%m"),
      age: e.dateDiff("at", new Date("2026-02-06"), "day"),
      memo: e.ifNull("note", e.value("none")),
    })).omit("_id", "userId", "items", "at", "note", "status", "code", "total");
    type Row = ResultOf<typeof q>;
    expectTypeOf<Row["size"]>().toEqualTypeOf<"big" | "small">();
    expectTypeOf<Row["per"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Row["age"]>().toEqualTypeOf<number>();
    expect(await q.run()).toEqual([
      { lines: 150, per: 75, label: "A2/", size: "small", level: 2, pens: 1, month: "01", age: 35, memo: "none" },
      { lines: 0, per: null, label: "B2/GIFT wrap", size: "big", level: 3, pens: 0, month: "02", age: 2, memo: "GIFT wrap" },
    ]);
  });

  it.each<[string, any]>([
    ["eq", { total: 150 }], ["array means in", { code: ["A1", "B1"] }], ["null matches missing", { note: null }],
    ["ne", { note: { ne: "gift" } }], ["lt skips missing", { note: { lt: "z" } }], ["gte", { total: { gte: 150 } }],
    ["between", { total: { between: [50, 150] } }], ["nin", { note: { nin: ["gift"] } }], ["in with null", { note: { in: [null, "gift"] } }],
    ["exists", { note: { exists: true } }], ["missing", { note: { exists: false } }], ["like", { note: { like: "gift" } }],
    ["startsWith", { code: { startsWith: "A" } }], ["regex", { note: /^gift$/i }], ["not", { note: { not: { gt: "a" } } }],
    ["size", { items: { size: 1 } }], ["or", { or: [{ code: "A1" }, { total: 900 }] }], ["nor", { nor: [{ code: "A1" }, { status: "pending" }] }],
    ["two fields", { status: "paid", total: { gt: 60 } }], ["date", { at: { gte: "2026-02-01" } }],
  ])("a condition means the same as match: %s", async (_name, filter) => {
    const [r] = await orders().group(null, (g) => ({ n: g.count(filter) })).run();
    const expected = await orders().match(filter).count();
    expect(r!.n).toBe(expected);
    expect(expected).toBeGreaterThan(0);
  });
});

describe("optimizing the new steps", () => {
  const paid = () => db.users.agg().join("orders");
  it.each<[string, () => { state: any; toPipeline(): any[]; run(): Promise<any[]> }]>([
    ["join, unwind, group", () => paid().unwind("orders").group("orders.status", (g) => ({ sum: g.sum("orders.total") })).sort("status")],
    ["join, match in join, pick", () => paid().match({ "orders.status": "paid" }).sort("name").pick("name", "orders.code")],
    ["join, unwind, deeper unwind, pick", () => paid().unwind("orders").unwind("orders.items").sort("orders.code", "orders.items.name").pick("name", "orders.items.name")],
    ["join, set, pick", () => paid().set((e) => ({ n: e.size("orders") })).sort("name").pick("name", "n")],
    ["join, bucket", () => paid().unwind("orders").bucket("orders.total", [0, 100, 1000])],
    ["unused join, group", () => paid().group("city").sort("city")],
    ["unwound join, only counted", () => paid().unwind("orders").group("city", (g) => ({ n: g.count() })).sort("city")],
    ["join, window, pick", () => orders().join("users").window({ by: "users.city", sort: "total" }, (w) => ({ s: w.sum("total") })).sort("code").pick("code", "s")],
    ["tree, sort, limit", () => db.folders.agg().ancestors().sort("name").limit(2).pick("name", "ancestors.name")],
    ["pick, facet", () => paid().pick("name", "orders.total").facet({ a: (q) => q.sort("name").limit(1) })],
  ])("same result as written: %s", async (_name, build) => {
    const q = build();
    const plain = await db.mongo.collection((q as any).table).aggregate(compile(q.state.stages)).toArray();
    expect(plain.length).toBeGreaterThan(0);
    // MongoDB returns the documents of a tree in no particular order.
    const ordered = (rows: any[]) => rows.map((r) =>
      r.ancestors ? { ...r, ancestors: [...r.ancestors].sort((a, b) => a.name.localeCompare(b.name)) } : r);
    expect(ordered(await q.run())).toEqual(ordered(plain));
  });

  it("reads only the needed fields of a join before a group, and drops an unused one", () => {
    const [lookup] = paid().unwind("orders").group("orders.status", (g) => ({ sum: g.sum("orders.total") })).toPipeline();
    expect(lookup!.$lookup.pipeline).toEqual([{ $project: { _id: 0, status: 1, total: 1 } }]);
    expect(paid().group("city").toPipeline()[0]).toHaveProperty("$group");
    expect(db.folders.agg().ancestors().sort("name").limit(2).toPipeline().map((s) => Object.keys(s)[0])).toEqual(["$sort", "$limit", "$graphLookup"]);
  });
});
