import { Aggregator, ProcessingMode } from "mingo";

type Doc = Record<string, any>;

/**
 * Runs a pipeline over plain arrays with mingo. `$lookup` is done here, because mingo ignores
 * localField/foreignField as soon as the lookup has a pipeline (also in 7.2); so are the stages that can contain one.
 */
export class MemoryDatabase {
  private readonly indexes = new Map<string, Map<string, Doc[]>>();

  constructor(private readonly data: Record<string, Doc[]>) {}

  run(collection: string, pipeline: Doc[]): Doc[] {
    return this.stages(this.data[collection] ?? [], pipeline);
  }

  private stages(docs: Doc[], pipeline: Doc[]): Doc[] {
    let current = docs;
    let simple: Doc[] = [];
    const flush = () => {
      if (!simple.length) return;
      current = new Aggregator(simple, {
        collectionResolver: (name: string) => this.data[name] ?? [],
        processingMode: ProcessingMode.CLONE_INPUT,
      }).run(current) as Doc[];
      simple = [];
    };
    for (const stage of pipeline) {
      const { $lookup, $facet, $unionWith } = stage;
      if ($lookup?.localField && $lookup.from) {
        flush();
        current = this.lookup(current, $lookup);
      } else if ($facet) {
        flush();
        const input = current;
        current = [Object.fromEntries(Object.entries($facet as Record<string, Doc[]>).map(([k, sub]) => [k, this.stages(input, sub)]))];
      } else if ($unionWith) {
        flush();
        const { coll, pipeline: sub = [] } = typeof $unionWith === "string" ? { coll: $unionWith } : $unionWith;
        current = [...current, ...this.run(coll, sub)];
      } else simple.push(stage);
    }
    flush();
    return current;
  }

  private lookup(docs: Doc[], { from, localField, foreignField, as, pipeline = [] }: Doc): Doc[] {
    if (as.includes(".")) throw new Error("The demo cannot write a $lookup into a nested field");
    const index = this.index(from, foreignField);
    return docs.map((doc) => {
      const found = new Set(valuesAt(doc, localField).flatMap((v) => index.get(keyOf(v)) ?? []));
      const matches = found.size > 1 ? this.data[from]!.filter((d) => found.has(d)) : [...found];
      return { ...doc, [as]: this.stages(matches, pipeline) };
    });
  }

  /** The data never changes, so documents are looked up like through a database index. */
  private index(collection: string, field: string): Map<string, Doc[]> {
    const id = `${collection}:${field}`;
    let index = this.indexes.get(id);
    if (!index) {
      index = new Map();
      for (const doc of this.data[collection] ?? []) {
        for (const key of new Set(valuesAt(doc, field).map(keyOf))) index.set(key, [...(index.get(key) ?? []), doc]);
      }
      this.indexes.set(id, index);
    }
    return index;
  }
}

/** All values at a path, looking into lists; a missing value counts as null, as in MongoDB. */
function valuesAt(doc: Doc, path: string): unknown[] {
  let values: unknown[] = [doc];
  for (const part of path.split(".")) {
    values = values.flat().map((v) => (typeof v === "object" && v !== null ? (v as Doc)[part] : undefined));
  }
  const flat = values.flat();
  return flat.length ? flat.map((v) => v ?? null) : [null];
}

function keyOf(v: unknown): string {
  if (v instanceof Date) return `date:${v.getTime()}`;
  if (typeof v === "object" && v !== null && "toHexString" in v) return `id:${(v as { toHexString(): string }).toHexString()}`;
  return `${typeof v}:${JSON.stringify(v)}`;
}
