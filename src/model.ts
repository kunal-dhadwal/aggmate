import type { ClientSession, Collection, Document, IndexDescription } from "mongodb";
import { Agg, type Runtime } from "./agg.js";
import { QueryError } from "./errors.js";
import { type Shape, castShape, listPaths, resolve } from "./field.js";
import { type Scope, compileFilter, lookup } from "./filter.js";
import { type Registry, type Relation, collectionName, refsOf, relationsOf } from "./table.js";
import type { DocOf, Filter, InputOf, Update } from "./types.js";

export interface WriteOptions {
  session?: ClientSession;
}

type IdOf<R extends Registry, T extends keyof R> = InputOf<R, T> extends { _id?: infer I } ? NonNullable<I> : never;

/** One table: reads through `agg`/`find`, plus validated writes. */
export class Model<R extends Registry, T extends keyof R & string> {
  constructor(
    private readonly rt: Runtime,
    private readonly table: T,
  ) {}

  private get scope(): Scope {
    return { shape: this.rt.tables[this.table]!.shape as Shape, open: false };
  }

  /** The driver's own collection, for anything not covered here. */
  get collection(): Collection<Document> {
    return this.rt.mongo().collection(collectionName(this.rt.tables, this.table));
  }

  /** Start an aggregation. */
  agg(): Agg<R, T, DocOf<R, T>> {
    return Agg.start(this.rt, this.table);
  }

  /** Short for `.agg().match(filter)`; finish with `.run()`. */
  find(filter: Filter<DocOf<R, T>> = {} as Filter<DocOf<R, T>>): Agg<R, T, DocOf<R, T>> {
    return this.agg().match(filter);
  }

  findOne(filter: Filter<DocOf<R, T>>): Promise<DocOf<R, T> | null> {
    return this.find(filter).first();
  }

  findById(id: IdOf<R, T>): Promise<DocOf<R, T> | null> {
    return this.findOne(this.byId(id));
  }

  count(filter?: Filter<DocOf<R, T>>): Promise<number> {
    return this.find(filter).count();
  }

  /** Validates, fills defaults and saves. Returns the saved document. */
  async insert(doc: InputOf<R, T>, options: WriteOptions = {}): Promise<DocOf<R, T>> {
    const value = castShape(this.scope.shape, doc as Record<string, unknown>);
    await this.write((c) => c.insertOne(value, options));
    return value as DocOf<R, T>;
  }

  /** Like `insert` for many documents. Nothing is saved when any of them is invalid. */
  async insertMany(docs: InputOf<R, T>[], options: WriteOptions = {}): Promise<DocOf<R, T>[]> {
    const values = docs.map((d) => castShape(this.scope.shape, d as Record<string, unknown>));
    if (values.length) await this.write((c) => c.insertMany(values, options));
    return values as DocOf<R, T>[];
  }

  /** Updates the first match. Returns the document after the update, or null when nothing matched. */
  async updateOne(
    filter: Filter<DocOf<R, T>>,
    update: Update<DocOf<R, T>>,
    options: WriteOptions = {},
  ): Promise<DocOf<R, T> | null> {
    const f = compileFilter(filter, this.scope);
    const u = this.compileUpdate(update);
    return (await this.write((c) => c.findOneAndUpdate(f, u, { ...options, returnDocument: "after" }))) as DocOf<R, T> | null;
  }

  updateById(id: IdOf<R, T>, update: Update<DocOf<R, T>>, options?: WriteOptions): Promise<DocOf<R, T> | null> {
    return this.updateOne(this.byId(id), update, options);
  }

  /** Updates every match. Returns how many documents matched. */
  async updateMany(filter: Filter<DocOf<R, T>>, update: Update<DocOf<R, T>>, options: WriteOptions = {}): Promise<number> {
    const f = compileFilter(filter, this.scope);
    const u = this.compileUpdate(update);
    return (await this.write((c) => c.updateMany(f, u, options))).matchedCount;
  }

  /** Deletes the first match. Returns whether something was deleted. */
  async deleteOne(filter: Filter<DocOf<R, T>>, options: WriteOptions = {}): Promise<boolean> {
    const f = compileFilter(filter, this.scope);
    return (await this.write((c) => c.deleteOne(f, options))).deletedCount > 0;
  }

  deleteById(id: IdOf<R, T>, options?: WriteOptions): Promise<boolean> {
    return this.deleteOne(this.byId(id), options);
  }

  /** Deletes every match; `{}` empties the table. Returns how many were deleted. */
  async deleteMany(filter: Filter<DocOf<R, T>>, options: WriteOptions = {}): Promise<number> {
    const f = compileFilter(filter, this.scope);
    return (await this.write((c) => c.deleteMany(f, options))).deletedCount;
  }

  /** What this table offers: field paths, and the joins found from `t.ref()`. */
  describe(): { fields: string[]; joins: Relation[] } {
    return { fields: listPaths(this.scope.shape), joins: relationsOf(this.rt.tables, this.table) };
  }

  /** Creates indexes for every ref, `.index()`, `.unique()` and the `indexes` option. Never drops any. */
  async createIndexes(): Promise<string[]> {
    const specs = new Map<string, IndexDescription>();
    const add = (key: IndexDescription["key"], extra: Partial<IndexDescription> = {}) => {
      const id = JSON.stringify(Object.entries(key));
      specs.set(id, { ...specs.get(id), key, ...extra });
    };
    const { shape } = this.scope;
    for (const ref of refsOf(shape)) add({ [ref.path]: 1 });
    for (const path of listPaths(shape)) {
      const def = resolve(shape, path)!.field.def;
      if (def.index) add({ [path]: 1 });
      if (def.kind === "point") add({ [path]: "2dsphere" });
      // Without sparse, two documents missing an optional unique field would clash.
      if (def.unique) add({ [path]: 1 }, { unique: true, ...(def.optional ? { sparse: true } : {}) });
    }
    // MongoDB allows one text index per collection, so all fields share it.
    const text = listPaths(shape).filter((p) => resolve(shape, p)!.field.def.text);
    if (text.length) add(Object.fromEntries(text.map((p) => [p, "text"])));
    for (const spec of this.rt.tables[this.table]!.options.indexes ?? []) {
      const key: Record<string, 1 | -1> = {};
      for (const f of spec.fields) {
        const path = f.replace(/^-/, "");
        lookup(this.scope, path, `indexes of "${this.table}"`);
        key[path] = f.startsWith("-") ? -1 : 1;
      }
      add(key, {
        ...(spec.unique ? { unique: true } : {}),
        ...(spec.expireAfterSeconds !== undefined ? { expireAfterSeconds: spec.expireAfterSeconds } : {}),
      });
    }
    return specs.size ? this.collection.createIndexes([...specs.values()]) : [];
  }

  private byId(id: unknown): Filter<DocOf<R, T>> {
    return { _id: { eq: id } } as unknown as Filter<DocOf<R, T>>;
  }

  private async write<V>(fn: (c: Collection<Document>) => Promise<V>): Promise<V> {
    try {
      return await fn(this.collection);
    } finally {
      // Also after a failure: some documents may have been written.
      this.rt.cache.invalidate(collectionName(this.rt.tables, this.table));
    }
  }

  private compileUpdate(update: Update<DocOf<R, T>>): Document {
    const { set, inc, unset, push, pull, ...other } = update as {
      set?: Document; inc?: Document; unset?: string[]; push?: Document; pull?: Document;
    };
    const unknown = Object.keys(other)[0];
    if (unknown) throw new QueryError(`Unknown update "${unknown}". Use set, inc, unset, push or pull`);

    const out: Document = {};
    const each = (values: Document | undefined, op: string, fn: (path: string, value: unknown) => unknown) => {
      for (const [path, value] of Object.entries(values ?? {})) {
        if (value === undefined) throw new QueryError(`Update value for "${path}" is undefined`);
        if (path === "_id") throw new QueryError("_id cannot be changed");
        (out[op] ??= {})[path] = fn(path, value);
      }
    };
    const fieldAt = (path: string, where: string) => lookup(this.scope, path, where)!.field;
    const elements = (path: string, value: unknown, where: string): unknown[] => {
      const field = fieldAt(path, where);
      if (field.def.kind === "any") return Array.isArray(value) ? value : [value];
      if (field.def.kind !== "array") throw new QueryError(`"${path}" is not a list; ${where} needs one`);
      return field.cast(Array.isArray(value) ? value : [value], path);
    };

    each(set, "$set", (path, value) => fieldAt(path, "set").cast(value, path));
    each(inc, "$inc", (path, value) => {
      if (!["number", "any"].includes(fieldAt(path, "inc").def.kind)) throw new QueryError(`"${path}" is not a number`);
      if (typeof value !== "number" || !Number.isFinite(value)) throw new QueryError(`inc of "${path}" needs a number`);
      return value;
    });
    each(push, "$push", (path, value) => ({ $each: elements(path, value, "push") }));
    each(pull, "$pullAll", (path, value) => elements(path, value, "pull"));
    for (const path of unset ?? []) {
      const { def } = fieldAt(path, "unset");
      if (!def.optional && def.kind !== "any") throw new QueryError(`"${path}" is required and cannot be removed`);
      (out.$unset ??= {})[path] = "";
    }
    if (!Object.keys(out).length) throw new QueryError("The update is empty");
    if (this.rt.tables[this.table]!.options.timestamps && out.$set?.updatedAt === undefined) {
      (out.$set ??= {}).updatedAt = new Date();
    }
    return out;
  }
}
