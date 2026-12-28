import { resolve } from "node:path";
import type { ObjectId } from "mongodb";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { ResultOf } from "../src/index.js";
import { makeDb } from "./shop.js";

const db = makeDb();

// Checked by `npm run typecheck`; at runtime these only build queries.
describe("result types", () => {
  it("reads every field type precisely", () => {
    type Order = ResultOf<ReturnType<typeof db.orders.agg>>;
    expectTypeOf<Order>().toEqualTypeOf<{
      _id: ObjectId; userId: ObjectId; status: "pending" | "paid" | "cancelled"; total: number;
      items: { productId: ObjectId; qty: number }[]; createdAt: Date;
    }>();
  });

  it("follow joins, picks and groups", () => {
    const nested = db.users.agg()
      .join("orders", (o) => o.join("receipts").join("users", { as: "buyer" }))
      .pick("name", "age", "orders.total", "orders.receipts.no", "orders.buyer.email");
    expectTypeOf<ResultOf<typeof nested>>().toEqualTypeOf<{
      name: string;
      age?: number;
      orders: { total: number; receipts: { no: string }[]; buyer: { email: string } | null }[];
    }>();

    const required = db.orders.agg().join("users", { as: "user", required: true }).pick("user.name");
    expectTypeOf<ResultOf<typeof required>>().toEqualTypeOf<{ user: { name: string } }>();

    const grouped = db.orders.agg().group(["userId", "createdAt:month"], (g) => ({ sum: g.sum("total"), all: g.unique("status") }));
    expectTypeOf<ResultOf<typeof grouped>>().toEqualTypeOf<{
      userId: ObjectId; createdAt: string; sum: number; all: ("pending" | "paid" | "cancelled")[];
    }>();
  });

  it("reject mistakes while typing", () => {
    const wrong = () => {
      // @ts-expect-error unknown field
      db.users.agg().match({ nme: "x" });
      // @ts-expect-error wrong enum value
      db.orders.agg().match({ status: "payed" });
      // @ts-expect-error unknown operator
      db.users.agg().match({ age: { gtee: 1 } });
      // @ts-expect-error products and users are not linked
      db.users.agg().join("products");
      // @ts-expect-error limit is mandatory
      db.users.agg().skipLimit({ skip: 1 });
      // @ts-expect-error field was not picked
      db.users.agg().pick("name").sort("age");
      // @ts-expect-error not a number
      db.orders.agg().group("status", (g) => ({ x: g.sum("status") }));
      // @ts-expect-error email is missing
      void db.users.insert({ name: "x" });
    };
    expect(wrong).toBeTypeOf("function");
  });
});

describe("editor suggestions", () => {
  // Asks the TypeScript language service, i.e. exactly what VS Code shows. `|` marks the cursor.
  const file = resolve("test/__cursor__.ts");
  let text = "";
  let version = 0;
  const options: ts.CompilerOptions = {
    strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, types: ["node"],
  };
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getScriptFileNames: () => [file],
    getScriptVersion: (f) => (f.endsWith("__cursor__.ts") ? String(version) : "0"),
    getScriptSnapshot: (f) => {
      const source = f.endsWith("__cursor__.ts") ? text : ts.sys.readFile(f);
      return source === undefined ? undefined : ts.ScriptSnapshot.fromString(source);
    },
    getCurrentDirectory: () => process.cwd(),
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: (f) => f.endsWith("__cursor__.ts") || ts.sys.fileExists(f),
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  });
  const suggestions = (code: string) => {
    const source = `import { makeDb } from "./shop.js";\nconst db = makeDb();\n${code}`;
    const cursor = source.indexOf("|");
    text = source.replace("|", "");
    version++;
    return (service.getCompletionsAtPosition(file, cursor, {})?.entries ?? []).map((e) => e.name.replace(/"/g, ""));
  };

  it.each([
    ["filter fields", "db.users.agg().match({ | })", ["name", "email", "address.city", "or"]],
    ["operators", "db.users.agg().match({ age: { | } })", ["gt", "gte", "between"]],
    ["enum values", 'db.orders.agg().match({ status: "|" })', ["paid", "pending"]],
    ["tables that can be joined", 'db.users.agg().join("|")', ["orders", "messages"]],
    ["nested tables", 'db.users.agg().join("orders", (o) => o.join("|"))', ["receipts", "products", "users"]],
    ["fields to pick, joined ones too", 'db.users.agg().join("orders", (o) => o.join("receipts")).pick("|")', ["name", "orders.total", "orders.receipts.no"]],
    ["further fields to pick", 'db.users.agg().pick("name", "|")', ["email", "address.city"]],
    ["sort", 'db.users.agg().sort("|")', ["name", "-createdAt"]],
    ["group keys", 'db.orders.agg().group("|")', ["status", "createdAt:month"]],
    ["only numbers to sum", 'db.orders.agg().group("status", (g) => ({ x: g.sum("|") }))', ["total", "items.qty"]],
    ["skipLimit parameters", "db.users.agg().skipLimit({ | })", ["skip", "limit"]],
    ["bucket field", 'db.orders.agg().bucket("|", [0, 1])', ["total", "createdAt"]],
    ["parts of a facet", 'db.orders.agg().facet({ a: (q) => q.countBy("|") })', ["status", "createdAt:week"]],
    ["window", 'db.orders.agg().window({ by: "|" }, (w) => ({ n: w.count() }))', ["userId", "status"]],
    ["window calculations", "db.orders.agg().window({}, (w) => ({ n: w.| }))", ["rank", "sum", "shift"]],
    ["calculations", 'db.orders.agg().set((e) => ({ x: e.multiply("|") }))', ["total"]],
    ["fields of list items", 'db.orders.agg().set((e) => ({ x: e.sumOf("items", (i) => i.multiply("|", "qty")) }))', ["qty"]],
    ["filter of a count", 'db.orders.agg().group("status", (g) => ({ n: g.count({ | }) }))', ["total", "status"]],
    ["via", 'db.messages.agg().join("users", { via: "|" })', ["from", "to"]],
  ])("%s", (_name, code, expected) => {
    expect(suggestions(code)).toEqual(expect.arrayContaining(expected));
  });

  it("does not offer unrelated tables or non-numbers", () => {
    expect(suggestions('db.users.agg().join("|")')).not.toContain("products");
    expect(suggestions('db.orders.agg().group("status", (g) => ({ x: g.sum("|") }))')).not.toContain("status");
  });
});
