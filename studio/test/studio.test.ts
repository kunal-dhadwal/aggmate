import { readFileSync } from "node:fs";
import { MongoMemoryServer } from "mongodb-memory-server";
import { BSON, MongoClient } from "mongodb";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demoBackend } from "../src/demo/backend.js";
import { demoData } from "../src/demo/data.js";
import { demoDb } from "../src/demo/schema.js";
import { studio, studioHandler } from "../src/server/index.js";
import type { Backend } from "../src/ui/backend.js";
import { Engine } from "../src/ui/engine.js";
import { features } from "../src/ui/examples.js";
import { advise, changes, usedFeatures } from "../src/ui/insights.js";
import { assertReadOnly } from "../src/shared/guard.js";
import { type Info, schemaTypes } from "../src/shared/schema.js";

const js = (code: string) => ts.transpile(code, { target: ts.ScriptTarget.ES2022 });

let server: MongoMemoryServer;
let client: MongoClient;
let app: { url: string; close(): Promise<void> };
let demo: Backend;
let info: Info;
const post = (path: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
  fetch(`${app.url}/api/${path}`, { method: "POST", headers, body: BSON.EJSON.stringify(body as any) });
const live: Backend = {
  info: async () => BSON.EJSON.parse(await (await fetch(`${app.url}/api/info`)).text()),
  run: async (collection, pipeline) => {
    const res = await post("run", { collection, pipeline });
    const value = BSON.EJSON.parse(await res.text());
    if (!res.ok) throw new Error(value.error);
    return value;
  },
};

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  client = await MongoClient.connect(server.getUri());
  const mongo = client.db("shop");
  for (const [name, docs] of Object.entries(demoData())) await mongo.collection(name).insertMany(docs);
  const db = demoDb().use(mongo);
  await db.users.createIndexes();
  app = await studio(db as any, { port: 0, maxDocs: 100 });
  demo = await demoBackend();
  info = await demo.info();
});
afterAll(async () => {
  await app?.close();
  await client?.close();
  await server?.stop();
});

describe("server", () => {
  it("describes the schema with counts and the indexes that really exist", async () => {
    const real = await live.info();
    expect(real.schema).toEqual(info.schema);
    expect(real.tables.orders!.count).toBe(2000);
    expect(real.tables.users!.indexes).toContainEqual({ name: "email_1", key: { email: 1 }, unique: true });
    expect(real.tables.orders!.indexes.map((i) => i.name)).toEqual(["_id_"]);
  });

  it("refuses everything that does not only read the tables of the schema", async () => {
    const refused: [string, any[]][] = [
      ["$out", [{ $out: "users" }]],
      ["$merge", [{ $merge: { into: "users" } }]],
      ["nested $out", [{ $facet: { a: [{ $out: "x" }] } }]],
      ["$function", [{ $set: { a: { $function: { body: "function(){}", args: [], lang: "js" } } } }]],
      ["$where", [{ $match: { $or: [{ $where: "1" }] } }]],
      ["other collection", [{ $lookup: { from: "secrets", pipeline: [], as: "x" } }]],
      ["other collection in a union", [{ $unionWith: "secrets" }]],
      ["other database", [{ $lookup: { from: { db: "admin", coll: "users" }, pipeline: [], as: "x" } }]],
      ["server details", [{ $currentOp: {} }]],
      ["two names", [{ $match: {}, $out: "x" }]],
    ];
    for (const [name, pipeline] of refused) {
      expect(() => assertReadOnly(pipeline, new Set(["users"])), name).toThrow();
      expect((await post("run", { collection: "users", pipeline })).status, name).toBe(400);
      expect((await post("explain", { collection: "users", pipeline })).status, name).toBe(400);
    }
    expect((await post("run", { collection: "secrets", pipeline: [] })).status).toBe(400);
    expect(await client.db("shop").collection("users").countDocuments()).toBe(200);
  });

  it("limits results and protects against other websites", async () => {
    const result = await live.run("orders", []);
    expect([result.docs.length, result.truncated]).toEqual([100, true]);
    expect((await post("run", { collection: "users", pipeline: [] }, { "content-type": "text/plain" })).status).toBe(415);
    const { request } = await import("node:http");
    const status = await new Promise((resolve) => request(`${app.url.replace("localhost", "127.0.0.1")}/api/info`, { headers: { host: "evil.example" } }, (r) => resolve(r.statusCode)).end());
    expect(status).toBe(403);
    expect((await fetch(`${app.url}/../package.json`)).status).toBe(404);
  });

  it("insists on authorize in production", () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() => studioHandler(demoDb() as any)).toThrow("authorize");
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});

describe("queries", () => {
  const plain = (v: unknown) => JSON.parse(BSON.EJSON.stringify(v as any));

  it("every example compiles, and gives the same result in the browser as in MongoDB", async () => {
    const list = features(info.schema);
    expect(list.filter((f) => !f.code).map((f) => f.id)).toEqual(["search", "near"]);
    const shop = new Engine(info.schema, demo);
    const real = new Engine(info.schema, live);
    for (const f of list.filter((x) => x.code)) {
      const [a, b] = [await shop.execute(js(f.code!)), await real.execute(js(f.code!))];
      expect(usedFeatures(a, f.code!).has(f.id), f.id).toBe(true);
      expect(Array.isArray(a.value) ? a.value.length : 1, f.id).toBeGreaterThan(0);
      if (f.id === "sample") continue;
      // Without a sort neither engine promises an order, and MongoDB chooses its own bucket limits.
      const ordered = /\.sort\(/.test(f.code!) || f.id === "paginate";
      // The documents of a tree come in no particular order either.
      if (f.id === "tree") for (const o of [a, b]) for (const d of o.value as any[]) d.descendants.sort((x: any, y: any) => x.title.localeCompare(y.title));
      const norm = (v: unknown) => (Array.isArray(v) && !ordered ? plain(v).map((x: any) => JSON.stringify(sortKeys(x))).sort() : sortKeys(plain(v)));
      if (f.id === "bucket") expect((a.value as any[]).length).toBe((b.value as any[]).length);
      else expect(norm(a.value), f.id).toEqual(norm(b.value));
    }
  });

  it("typed examples have no type errors", () => {
    const files: Record<string, string> = {
      "/node_modules/aggmate/index.d.ts": readFileSync("../dist/index.d.ts", "utf8"),
      "/node_modules/mongodb/index.d.ts": readFileSync("src/ui/mongodb-types.txt", "utf8"),
      "/schema.ts": schemaTypes(info.schema),
      ...Object.fromEntries(features(info.schema).filter((f) => f.code).map((f) => [`/${f.id}.ts`, f.code!])),
    };
    const options: ts.CompilerOptions = {
      strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Node10,
      lib: ["lib.es2022.d.ts"], types: [],
    };
    const host = ts.createCompilerHost(options);
    const { readFile, fileExists, getSourceFile } = host;
    host.readFile = (f) => files[f] ?? readFile(f);
    host.fileExists = (f) => f in files || fileExists(f);
    host.getSourceFile = (f, v) => (f in files ? ts.createSourceFile(f, files[f]!, v) : getSourceFile(f, v));
    host.directoryExists = (d) => Object.keys(files).some((f) => f.startsWith(`${d}/`)) || ts.sys.directoryExists(d);
    host.getCurrentDirectory = () => "/";
    const program = ts.createProgram(Object.keys(files), options, host);
    const errors = ts.getPreEmitDiagnostics(program).map((d) => `${d.file?.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
    expect(errors).toEqual([]);
  });

  it("accepts finished queries, several statements, and refuses writes", async () => {
    const e = new Engine(info.schema, demo);
    expect((await e.execute(js("db.users.agg().count()"))).value).toBe(200);
    expect((await e.execute(js("const q = db.users.agg();\nq.limit(2)"))).value).toHaveLength(2);
    const again = "db.orders.agg().countBy('status').cache(30)";
    expect((await e.execute(again)).fromCache).toBe(false);
    expect((await e.execute(again)).fromCache).toBe(true);
    await expect(e.execute("db.users.deleteMany({})")).rejects.toThrow("only reads");
    await expect(e.execute("db.users.agg().saveTo('orders', { mode: 'replaceAll' })")).rejects.toThrow("only reads");
    await expect(e.execute("db.users")).rejects.toThrow(".agg()");
    await expect(e.execute("db.users.agg().match({ nam: 1 })")).rejects.toThrow('Did you mean "name"?');
  });

  it("explains optimizations and gives advice", async () => {
    const e = new Engine(info.schema, demo);
    const o = await e.execute(`db.users.agg().join("orders").join("reviews").match({ "address.city": "Pune" }).sort("name").limit(5).pick("name", "orders.total")`);
    expect(changes(o.query!.stages, o.query!.optimized)).toEqual([
      'Moved filter, sort and limit before the join "orders", so fewer documents are joined',
      'Reads only total from "orders"',
      'Removed the join "reviews": nothing reads it',
    ]);
    expect(advise(info, o).map((a) => a.title)).toEqual(["Add an index on address.city", "Let an index do the sorting"]);
    const good = await e.execute(`db.orders.agg().match({ status: "paid" }).sort("-createdAt").limit(5)`);
    expect(changes(good.query!.stages, good.query!.optimized)).toEqual([]);
    expect(advise(info, good)).toEqual([]);
    const times = await e.compare(o.query!);
    expect(times.sent).toBeGreaterThan(0);
  });
});

function sortKeys(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (typeof v !== "object" || v === null) return typeof v === "number" ? Number(v.toPrecision(12)) : v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
}
