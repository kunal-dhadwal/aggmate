const STAGES = new Set([
  "$addFields", "$bucket", "$bucketAuto", "$count", "$densify", "$facet", "$fill", "$geoNear", "$graphLookup", "$group",
  "$limit", "$lookup", "$match", "$project", "$redact", "$replaceRoot", "$replaceWith", "$sample", "$search", "$searchMeta",
  "$set", "$setWindowFields", "$skip", "$sort", "$sortByCount", "$unionWith", "$unset", "$unwind", "$vectorSearch",
]);
/** Operators that run JavaScript on the server. */
const SCRIPT = new Set(["$function", "$accumulator", "$where"]);

/** Throws unless the pipeline only reads, and only from the given collections. */
export function assertReadOnly(pipeline: unknown, collections: ReadonlySet<string>): void {
  if (!Array.isArray(pipeline)) throw new Error("A pipeline must be a list of stages");
  for (const stage of pipeline) {
    const names = typeof stage === "object" && stage !== null ? Object.keys(stage) : [];
    const name = names[0];
    if (names.length !== 1 || !name) throw new Error("Every stage must have exactly one name");
    if (!STAGES.has(name)) throw new Error(`${name} is not allowed: the studio only reads data`);
    const body = (stage as Record<string, any>)[name];
    noScripts(body);
    if (name === "$lookup" || name === "$graphLookup") {
      if (body?.from !== undefined) known(body.from, collections);
      else if (name === "$graphLookup") throw new Error("$graphLookup needs from");
      if (body?.pipeline !== undefined) assertReadOnly(body.pipeline, collections);
    } else if (name === "$unionWith") {
      const coll = typeof body === "string" ? body : body?.coll;
      if (coll !== undefined) known(coll, collections);
      if (body?.pipeline !== undefined) assertReadOnly(body.pipeline, collections);
    } else if (name === "$facet") {
      for (const sub of Object.values(body ?? {})) assertReadOnly(sub, collections);
    }
  }
}

function known(name: unknown, collections: ReadonlySet<string>): void {
  // Also refuses { db, coll }, which would reach into another database.
  if (typeof name !== "string" || !collections.has(name)) {
    throw new Error(`Collection ${JSON.stringify(name)} is not part of the schema`);
  }
}

function noScripts(value: unknown): void {
  if (Array.isArray(value)) return value.forEach(noScripts);
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (SCRIPT.has(key)) throw new Error(`${key} is not allowed: it runs JavaScript on the server`);
    noScripts(child);
  }
}
