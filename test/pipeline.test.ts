import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { defineDb, t, table } from "../src/index.js";
import { makeDb } from "./shop.js";

const db = makeDb();
const id = "507f1f77bcf86cd799439011";
const kinds = (p: object[]) => p.map((s) => Object.keys(s)[0]);

describe("filters", () => {
  const match = (f: any) => (db.users.agg().match(f).toPipeline()[0] as any)?.$match;

  it("expands short operators and converts values", () => {
    expect(match({ _id: id })).toEqual({ _id: new ObjectId(id) });
    expect(match({ age: { gte: 18, lt: "60" } })).toEqual({ age: { $gte: 18, $lt: 60 } });
    expect(match({ age: { between: [1, 2] } })).toEqual({ age: { $gte: 1, $lte: 2 } });
    expect(match({ role: ["admin", "customer"] })).toEqual({ role: { $in: ["admin", "customer"] } });
    expect(match({ tags: "vip" })).toEqual({ tags: "vip" });
    expect(match({ name: { like: "a.b" } })).toEqual({ name: { $regex: "a\\.b", $options: "i" } });
    expect(match({ createdAt: { $gt: "2026-01-01" } })).toEqual({ createdAt: { $gt: new Date("2026-01-01") } });
    expect(match({ or: [{ age: 1 }, { "address.city": "Pune" }] })).toEqual({ $or: [{ age: 1 }, { "address.city": "Pune" }] });
    expect(match({ age: { not: { gt: 5 } } })).toEqual({ age: { $not: { $gt: 5 } } });
    expect(match({ address: { city: "Pune" } })).toEqual({ address: { city: "Pune" } });
  });

  it("rejects mistakes with a helpful message", () => {
    expect(() => match({ emial: "x" })).toThrow('Did you mean "email"?');
    expect(() => match({ age: { gtee: 1 } })).toThrow('Did you mean "gte"?');
    expect(() => match({ name: undefined })).toThrow(".when()");
    expect(() => match({ $where: "1" })).toThrow("Unknown field");
    expect(() => match({ _id: "nope" })).toThrow("expected ObjectId");
    expect(() => match({ role: "root" })).toThrow("admin | customer");
  });

  it("eq cannot be turned into an operator by untrusted input", () => {
    expect(() => match({ email: { eq: { gt: "" } } })).toThrow("expected string");
    expect(() => match({ email: { eq: { $ne: null } } })).toThrow("expected string");
  });
});

describe("optimizer", () => {
  it("filters and pages before joining", () => {
    const p = db.users.agg().join("orders").sort("name").match({ role: "admin" }).skipLimit({ skip: 5, limit: 10 }).toPipeline();
    expect(kinds(p)).toEqual(["$match", "$sort", "$skip", "$limit", "$lookup"]);
  });

  it("does not move steps that read the joined data or change the count", () => {
    expect(kinds(db.users.agg().join("orders").match({ "orders.total": 5 }).limit(1).toPipeline())).toEqual(["$lookup", "$match", "$limit"]);
    expect(kinds(db.users.agg().join("orders", { required: true }).limit(1).toPipeline())).toEqual(["$lookup", "$match", "$limit"]);
    expect(kinds(db.users.agg().limit(1).match({ age: 1 }).toPipeline())).toEqual(["$limit", "$match"]);
  });

  it("selects fields inside joins, at every level", () => {
    const p = db.users.agg().join("orders", (o) => o.join("receipts")).pick("name", "orders.total", "orders.receipts.no").toPipeline() as any[];
    expect(p[0].$lookup.pipeline.at(-1)).toEqual({ $project: { _id: 0, total: 1, receipts: 1 } });
    expect(p[0].$lookup.pipeline[0].$lookup.pipeline).toEqual([{ $project: { _id: 0, no: 1 } }]);
    expect(p[1]).toEqual({ $project: { _id: 0, name: 1, orders: 1 } });
  });

  it("removes unused joins and keeps required ones", () => {
    expect(kinds(db.users.agg().join("orders").pick("name").toPipeline())).toEqual(["$project"]);
    expect(kinds(db.users.agg().join("orders", { required: true }).pick("name").toPipeline())).toEqual(["$lookup", "$match", "$project"]);
  });

  it("merges filters without losing one on the same field", () => {
    const p = db.users.agg().match({ age: { gt: 1 } }).match({ age: { lt: 9 } }).match({ name: "x" }).toPipeline();
    expect(p).toEqual([{ $match: { $and: [{ age: { $gt: 1 } }, { age: { $lt: 9 } }], name: "x" } }]);
  });
});

describe("building queries", () => {
  it("does not change the original query", () => {
    const base = db.users.agg().match({ role: "admin" });
    base.limit(1);
    expect(kinds(base.toPipeline())).toEqual(["$match"]);
  });

  it("asks for via when a relation is ambiguous", () => {
    expect(() => db.messages.agg().join("users")).toThrow('{ via } with one of: "from", "to"');
    expect(() => db.categories.agg().join("categories", { as: "children" })).toThrow('"parentId", "categories.parentId"');
  });

  it("explains wrong joins, grouping in lists and bad numbers", () => {
    const agg = db.users.agg() as any;
    expect(() => agg.join("order")).toThrow('Did you mean "orders"?');
    expect(() => agg.join("orders").join("orders")).toThrow("pass another name");
    expect(() => agg.join("orders", () => {})).toThrow("must return the query");
    expect(() => db.orders.agg().group("items.productId")).toThrow(".unwind()");
    expect(() => agg.limit(0)).toThrow("limit must be");
    expect(() => agg.pick("name").sort("age")).toThrow("Unknown field");
    expect(() => agg.group("role").join("orders")).toThrow("no longer available");
  });

  it("checks the schema definition", () => {
    expect(() => defineDb({ a: table({ b: t.ref("nope") }) })).toThrow('unknown table "nope"');
    expect(() => defineDb({ close: table({}) })).toThrow("cannot be a table name");
    expect(() => table({ or: t.string() })).toThrow("reserved");
  });
});
