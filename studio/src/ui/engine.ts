import { ObjectId } from "mongodb";
import { Agg } from "../../../src/agg.js";
import { type Database, defineDb } from "../../../src/db.js";
import { t } from "../../../src/field.js";
import { Model } from "../../../src/model.js";
import { optimize } from "../../../src/optimize.js";
import { type Stage, compile } from "../../../src/stages.js";
import { type IndexInfo, type SchemaJson, schemaFromJson } from "../shared/schema.js";
import type { Backend, RunResult } from "./backend.js";

type Doc = Record<string, any>;

/** One trip to the database. */
export interface Trip extends RunResult {
  collection: string;
  pipeline: Doc[];
}

export interface Outcome {
  value: unknown;
  trips: Trip[];
  /** The aggregation behind the result, if there was one. */
  query?: { table: string; collection: string; stages: Stage[]; optimized: Stage[]; written: Doc[]; sent: Doc[]; cached: boolean };
  /** Answered from `.cache()` without a trip. */
  fromCache: boolean;
}

const readOnly = (): never => {
  throw new Error("The studio only reads data; run writes from your own code");
};

/** aggmate running in the browser, with a stand-in for the driver that sends pipelines to the backend. */
export class Engine {
  private readonly db: Database;
  private trips: Trip[] = [];
  private seen: { agg: any; stages: Stage[]; pipeline: Doc[] }[] = [];

  constructor(private readonly schema: SchemaJson, private readonly backend: Backend) {
    this.db = defineDb(schemaFromJson(schema));
    this.db.use({ collection: (name: string) => this.collection(name) } as any);
  }

  /** Joins possible from a table, each with the call to write and an example. */
  joins(table: string) {
    const all = ((this.db as any)[table] as Model<any, any>).describe().joins;
    const taken = this.schema[table]!.shape;
    return all.map((j) => {
      const via = all.filter((x) => x.target === j.target).length > 1 ? [`via: ${JSON.stringify(j.via)}`] : [];
      const as = j.target in taken ? [`as: "linked"`] : [];
      const options = [...via, ...as];
      const call = `.join(${JSON.stringify(j.target)}${options.length ? `, { ${options.join(", ")} }` : ""})`;
      return { ...j, call, code: `db.${table}.agg()\n  ${call}\n  .limit(10)` };
    });
  }

  private collection(name: string) {
    return new Proxy({
      aggregate: (pipeline: Doc[]) => ({
        toArray: () => this.trip(name, pipeline),
        explain: async () => {
          if (!this.backend.explain) throw new Error(".explain() needs a real MongoDB");
          return this.backend.explain(name, pipeline);
        },
        async *[Symbol.asyncIterator](this: { toArray(): Promise<Doc[]> }) {
          yield* await this.toArray();
        },
      }),
    }, { get: (target, key) => (key === "aggregate" ? target.aggregate : readOnly) });
  }

  private async trip(collection: string, pipeline: Doc[]): Promise<Doc[]> {
    const result = await this.backend.run(collection, pipeline);
    this.trips.push({ ...result, collection, pipeline });
    return result.docs;
  }

  /** Runs what was typed in the editor. The value of the last expression is the result. */
  async execute(js: string): Promise<Outcome> {
    this.trips = [];
    this.seen = [];
    const restore = this.watch();
    try {
      // Direct eval returns the last expression, so the editor needs no `return`. This is the user's own code.
      const evaluate = new Function("db", "t", "ObjectId", "code", "return eval(code)");
      let value = await evaluate(this.db, t, ObjectId, js);
      if (value instanceof Model) throw new Error('This is a table. Continue with ".agg()"');
      if (value === undefined) throw new Error("Nothing to run. End with a query such as db.users.agg().limit(5)");
      if (value instanceof Agg) value = await value.run();
      const first = this.seen[0];
      return {
        value,
        trips: this.trips,
        fromCache: this.seen.length > 0 && this.trips.length === 0,
        ...(first ? { query: this.describe(first) } : {}),
      };
    } finally {
      restore();
    }
  }

  private describe({ agg, stages, pipeline }: { agg: any; stages: Stage[]; pipeline: Doc[] }): NonNullable<Outcome["query"]> {
    const own = agg.state.stages as Stage[];
    // For `.count()` the library passes shortened stages and adds $count itself.
    const counting = "$count" in (pipeline[pipeline.length - 1] ?? {}) && stages !== own;
    return {
      table: agg.table,
      collection: this.schema[agg.table]!.collection,
      stages: own,
      optimized: counting ? stages : optimize(own),
      written: [...compile(own), ...(counting ? [{ $count: "n" }] : [])],
      sent: pipeline,
      cached: agg.state.cacheSeconds !== undefined,
    };
  }

  /** Notes which aggregations run while the user's code runs. */
  private watch(): () => void {
    const proto = Agg.prototype as any;
    const original = proto.execute;
    const seen = this.seen;
    proto.execute = function (stages: Stage[], pipeline: Doc[], options: unknown) {
      seen.push({ agg: this, stages, pipeline });
      return original.call(this, stages, pipeline, options);
    };
    return () => {
      proto.execute = original;
    };
  }

  /** Median time of the pipeline as written and as optimized. Runs both in turn, after one warm-up. */
  async compare(query: NonNullable<Outcome["query"]>): Promise<{ written: number; sent: number }> {
    const times = { written: [] as number[], sent: [] as number[] };
    for (let i = 0; i < 4; i++) {
      for (const which of ["written", "sent"] as const) {
        const { ms } = await this.backend.run(query.collection, query[which]);
        if (i > 0) times[which].push(ms);
      }
    }
    const median = (list: number[]) => list.sort((a, b) => a - b)[1]!;
    return { written: median(times.written), sent: median(times.sent) };
  }
}

/** The indexes `db.createIndexes()` would create, taken from the library itself. */
export async function plannedIndexes(schema: SchemaJson): Promise<Record<string, IndexInfo[]>> {
  const found: Record<string, IndexInfo[]> = {};
  const db = defineDb(schemaFromJson(schema));
  const collection = (name: string) => ({
    createIndexes: async (specs: IndexInfo[]) => {
      const table = Object.keys(schema).find((n) => schema[n]!.collection === name)!;
      found[table] = specs.map((s) => ({ ...s, name: Object.entries(s.key).map(([k, v]) => `${k}_${v}`).join("_") }));
      return [];
    },
  });
  db.use({ collection } as any);
  for (const name of Object.keys(schema)) found[name] = [];
  await db.createIndexes();
  return found;
}
