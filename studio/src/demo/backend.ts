import { assertReadOnly } from "../shared/guard.js";
import { type Info, schemaToJson } from "../shared/schema.js";
import type { Backend } from "../ui/backend.js";
import { plannedIndexes } from "../ui/engine.js";
import { demoData } from "./data.js";
import { MemoryDatabase } from "./run-pipeline.js";
import { demoTables } from "./schema.js";

/** Runs pipelines inside the browser, so the demo needs neither a server nor a database. */
export async function demoBackend(): Promise<Backend> {
  const data = demoData();
  const schema = schemaToJson(demoTables);
  const planned = await plannedIndexes(schema);
  const info: Info = {
    mode: "demo",
    database: "demo shop",
    schema,
    tables: Object.fromEntries(Object.keys(schema).map((name) => [
      name,
      { count: data[name]!.length, indexes: [{ name: "_id_", key: { _id: 1 } }, ...planned[name]!] },
    ])),
  };
  const collections = new Set(Object.keys(data));
  const memory = new MemoryDatabase(data);
  return {
    info: async () => info,
    async run(collection, pipeline) {
      assertReadOnly(pipeline, collections);
      const started = performance.now();
      const docs = memory.run(collection, pipeline);
      return { docs, ms: performance.now() - started, truncated: false };
    },
  };
}
