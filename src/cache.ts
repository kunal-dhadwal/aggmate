import { BSON, type Document } from "mongodb";
import { isPlainObject } from "./field.js";

interface Entry {
  docs: Document[];
  expires: number;
  versions: string;
}

/** In-memory results of `.cache()`. Lives in this process only. */
export class QueryCache {
  private entries = new Map<string, Entry>();
  private writes = new Map<string, number>();

  constructor(private readonly max: number) {}

  /** Call after writing to a collection: everything read from it becomes stale. */
  invalidate(collection: string): void {
    this.writes.set(collection, (this.writes.get(collection) ?? 0) + 1);
  }

  async wrap(collections: string[], pipeline: Document[], seconds: number, load: () => Promise<Document[]>) {
    const key = `${collections[0]}:${BSON.EJSON.stringify(pipeline, { relaxed: false })}`;
    const versions = this.versions(collections);
    const hit = this.entries.get(key);
    this.entries.delete(key);
    if (hit && hit.versions === versions && hit.expires > Date.now()) {
      this.entries.set(key, hit); // most recently used goes last
      return copy(hit.docs);
    }
    const docs = await load();
    // A write while loading may have been missed; do not store such a result.
    if (this.versions(collections) === versions) {
      this.entries.set(key, { docs: copy(docs), expires: Date.now() + seconds * 1000, versions });
      if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
    }
    return docs;
  }

  private versions(collections: string[]): string {
    return collections.map((c) => this.writes.get(c) ?? 0).join(",");
  }
}

/** Callers may change what they get, so the cache never shares objects. BSON values are treated as immutable. */
function copy<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copy) as T;
  if (value instanceof Date) return new Date(value) as T;
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copy(v)])) as T;
  return value;
}
