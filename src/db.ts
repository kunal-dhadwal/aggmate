import { MongoClient, type MongoClientOptions, type Db as MongoDb } from "mongodb";
import type { Runtime, SlowQuery } from "./agg.js";
import { QueryCache } from "./cache.js";
import { QueryError, suggest } from "./errors.js";
import { Model } from "./model.js";
import { type Registry, refsOf } from "./table.js";

export interface DbOptions {
  /** Report queries that take at least this many milliseconds. */
  slowMs?: number;
  /** Receives slow queries. Default: `console.warn`. */
  onSlow?: (info: SlowQuery) => void;
  /** Most results kept by `.cache()`. Default 500. */
  cacheSize?: number;
}

export class Database {
  private _client?: MongoClient;
  private _mongo?: MongoDb;

  /** Connect with a URI. The database name comes from `dbName` or the URI. */
  async connect(uri: string, options: MongoClientOptions & { dbName?: string } = {}): Promise<this> {
    if (this._client) throw new QueryError("Already connected; call close() first");
    const { dbName, ...clientOptions } = options;
    const client = new MongoClient(uri, clientOptions);
    try {
      await client.connect();
    } catch (e) {
      await client.close();
      throw e;
    }
    this._client = client;
    this._mongo = client.db(dbName);
    return this;
  }

  /** Reuse an existing connection, e.g. `db.use(mongoose.connection.db)`. You stay in charge of closing it. */
  use(mongo: MongoDb): this {
    this._mongo = mongo;
    return this;
  }

  async close(): Promise<void> {
    const client = this._client;
    this._client = undefined;
    this._mongo = undefined;
    await client?.close();
  }

  /** The driver's client, for sessions and transactions. Only set by `connect`. */
  get client(): MongoClient {
    if (!this._client) throw new QueryError("Not connected: call db.connect(uri) first");
    return this._client;
  }

  /** The driver's database. */
  get mongo(): MongoDb {
    if (!this._mongo) throw new QueryError("Not connected: call db.connect(uri) or db.use(connection) first");
    return this._mongo;
  }

  /** Creates the indexes of all tables. Run once at deploy or start-up. */
  async createIndexes(): Promise<void> {
    const models = Object.values(this).filter((v): v is Model<any, any> => v instanceof Model);
    await Promise.all(models.map((m) => m.createIndexes()));
  }
}

export type Db<R extends Registry> = Database & { readonly [T in keyof R & string]: Model<R, T> };

/** Describe all tables once; every query, join and suggestion is derived from this. */
export function defineDb<R extends Registry>(tables: R, options: DbOptions = {}): Db<R> {
  const db = new Database();
  const runtime: Runtime = {
    tables,
    cache: new QueryCache(options.cacheSize ?? 500),
    slowMs: options.slowMs,
    onSlow: options.onSlow ?? ((q) => console.warn(`[aggmate] slow query on "${q.table}": ${q.ms} ms`, JSON.stringify(q.pipeline))),
    mongo: () => db.mongo,
  };
  const names = Object.keys(tables);
  for (const name of names) {
    if (name in db) throw new QueryError(`"${name}" cannot be a table name; use the "collection" option instead`);
    for (const ref of refsOf(tables[name]!.shape)) {
      if (!names.includes(ref.to)) {
        throw new QueryError(`${name}.${ref.path} points to unknown table "${ref.to}". ${suggest(ref.to, names)}`);
      }
    }
    Object.defineProperty(db, name, { value: new Model(runtime, name), enumerable: true });
  }
  return db as Db<R>;
}
