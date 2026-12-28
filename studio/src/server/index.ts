import { readFileSync, readdirSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BSON, type Db as MongoDb, type Document } from "mongodb";
import type { Registry } from "../../../src/table.js";
import { assertReadOnly } from "../shared/guard.js";
import { type IndexInfo, type Info, schemaToJson } from "../shared/schema.js";

/** Any database made with aggmate's `defineDb`. */
export interface StudioDb {
  readonly mongo: MongoDb;
}

export interface HandlerOptions {
  /**
   * Decides who may use the studio; it shows the schema and all data of these tables.
   * Required when NODE_ENV is "production".
   */
  authorize?: (req: IncomingMessage) => boolean | Promise<boolean>;
  /** Most documents returned by one query. Default 500. */
  maxDocs?: number;
  /** A query is stopped after this many milliseconds. Default 10000. */
  maxTimeMS?: number;
}

export interface StudioOptions extends HandlerOptions {
  /** Default 4000; 0 picks a free port. */
  port?: number;
}

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".ttf": "font/ttf",
};
const MAX_BODY = 1_000_000;
/** Next to the built file; the sources (tests) use the same build. */
const UI_DIR = import.meta.url.endsWith("/src/server/index.ts") ? "../../dist/ui" : "ui";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** The tables are not part of aggmate's public API yet, so fail clearly if this ever changes. */
function tablesOf(db: StudioDb): Registry {
  for (const model of Object.values(db)) {
    const tables = (model as { rt?: { tables?: Registry } } | undefined)?.rt?.tables;
    if (tables) return tables;
  }
  throw new Error("aggmate-studio needs a database made with defineDb() from aggmate 0.1.x");
}

function loadFiles(): Map<string, Buffer> {
  const root = join(dirname(fileURLToPath(import.meta.url)), UI_DIR);
  const files = new Map<string, Buffer>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    // `path` is the older name of `parentPath`.
    const path = join(entry.parentPath ?? entry.path, entry.name);
    files.set(`/${relative(root, path).split(sep).join("/")}`, readFileSync(path));
  }
  return files;
}

/** Request handler for an existing server: `app.use("/studio", studioHandler(db))`. */
export function studioHandler(db: StudioDb, options: HandlerOptions = {}): Handler {
  if (process.env.NODE_ENV === "production" && !options.authorize) {
    throw new Error("aggmate-studio shows all data. In production pass { authorize } to decide who may open it");
  }
  const { maxDocs = 500, maxTimeMS = 10_000 } = options;
  const schema = schemaToJson(tablesOf(db));
  const collections = new Set(Object.values(schema).map((t) => t.collection));
  const files = loadFiles();

  const info = async (): Promise<Info> => {
    const tables = await Promise.all(
      Object.entries(schema).map(async ([name, def]) => {
        const collection = db.mongo.collection(def.collection);
        const [count, indexes] = await Promise.all([
          collection.estimatedDocumentCount(),
          // A collection that does not exist yet has no indexes and makes MongoDB answer with an error.
          collection.indexes().catch((e) => (e?.code === 26 ? [] : Promise.reject(e))),
        ]);
        return [name, { count, indexes: indexes.map(indexInfo) }] as const;
      }),
    );
    return { mode: "live", database: db.mongo.databaseName, schema, tables: Object.fromEntries(tables) };
  };

  const query = async (req: IncomingMessage) => {
    const body = await readBody(req);
    const pipeline = body.pipeline as Document[];
    if (typeof body.collection !== "string" || !collections.has(body.collection)) throw new HttpError(400, "Unknown collection");
    try {
      assertReadOnly(pipeline, collections);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    return { collection: db.mongo.collection(body.collection), pipeline };
  };

  const run = async (req: IncomingMessage) => {
    const { collection, pipeline } = await query(req);
    const started = performance.now();
    const docs = await collection.aggregate([...pipeline, { $limit: maxDocs + 1 }], { maxTimeMS }).toArray();
    const ms = performance.now() - started;
    return { docs: docs.slice(0, maxDocs), truncated: docs.length > maxDocs, ms };
  };

  const explain = async (req: IncomingMessage) => {
    const { collection, pipeline } = await query(req);
    return collection.aggregate(pipeline, { maxTimeMS }).explain("executionStats");
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (options.authorize && !(await options.authorize(req))) throw new HttpError(403, "Not allowed");
    const path = (req.url ?? "/").split("?")[0]!;
    if (req.method === "GET" || req.method === "HEAD") {
      if (path === "/api/info") return sendJson(res, 200, await info());
      // Relative links in the page only work below a trailing slash.
      const original = (req as { originalUrl?: string }).originalUrl?.split("?")[0];
      if (path === "/" && original && !original.endsWith("/")) {
        res.writeHead(302, { location: `./${original.split("/").pop()}/` });
        return void res.end();
      }
      return sendFile(res, files, path === "/" ? "/index.html" : path);
    }
    if (req.method === "POST" && path === "/api/run") return sendJson(res, 200, await run(req));
    if (req.method === "POST" && path === "/api/explain") return sendJson(res, 200, await explain(req));
    throw new HttpError(404, "Not found");
  };

  return (req, res) => {
    handle(req, res).catch((e: Error & { code?: unknown }) => {
      // Errors of MongoDB describe the user's own query, so they are shown.
      const status = e instanceof HttpError ? e.status : e.name.startsWith("Mongo") ? 400 : 500;
      if (status === 500) console.error("[aggmate-studio]", e);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "Something went wrong; see the server log" : e.message });
      else res.end();
    });
  };
}

/** Starts the studio on its own port, reachable from this computer only. */
export async function studio(db: StudioDb, options: StudioOptions = {}): Promise<{ url: string; close(): Promise<void> }> {
  const handler = studioHandler(db, options);
  const server: Server = createServer((req, res) => {
    // Another website could point its own name at 127.0.0.1 to read the answers.
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (host !== "localhost" && host !== "127.0.0.1") return sendJson(res, 403, { error: "Open the studio via localhost" });
    handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 4000, "127.0.0.1", resolve);
  });
  const address = server.address();
  const url = `http://localhost:${typeof address === "object" ? address?.port : ""}`;
  return {
    url,
    close: () => new Promise((resolve, reject) => {
      server.close((e) => (e ? reject(e) : resolve()));
      server.closeAllConnections();
    }),
  };
}

function indexInfo(ix: Document): IndexInfo {
  // Text indexes store their fields in `weights`.
  const key = ix.key._fts ? Object.fromEntries(Object.keys(ix.weights).map((k) => [k, "text"])) : { ...ix.key };
  return {
    name: ix.name, key,
    ...(ix.unique ? { unique: true } : {}), ...(ix.sparse ? { sparse: true } : {}),
    ...(ix.expireAfterSeconds !== undefined ? { expireAfterSeconds: ix.expireAfterSeconds } : {}),
  };
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Browsers ask before sending JSON to another site, so this also blocks foreign pages.
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Send JSON");
  const parsed = (req as { body?: unknown }).body; // already read by express.json()
  if (typeof parsed === "object" && parsed !== null) return BSON.EJSON.deserialize(parsed as Document) as Record<string, unknown>;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "The query is too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const value = BSON.EJSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value === "object" && value !== null) return value;
  } catch {
    // falls through
  }
  throw new HttpError(400, "Invalid JSON");
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(BSON.EJSON.stringify(value as Document, { relaxed: true }));
}

function sendFile(res: ServerResponse, files: Map<string, Buffer>, path: string): void {
  const file = files.get(path);
  if (!file) throw new HttpError(404, "Not found");
  res.writeHead(200, {
    "content-type": TYPES[extname(path)] ?? "application/octet-stream",
    "cache-control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
    // The query typed by the user is evaluated in their own browser, hence unsafe-eval.
    "content-security-policy":
      "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(file);
}
