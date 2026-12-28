import type { Document } from "mongodb";

export interface JoinStage {
  kind: "join";
  /** Collection name. */
  from: string;
  local: string;
  foreign: string;
  as: string;
  sub: Stage[];
  /** Result is a single document (or null) instead of a list. */
  single: boolean;
  /** Drop documents without a match. */
  required: boolean;
}

/** `$graphLookup` along a table's reference to itself. */
export interface TreeStage {
  kind: "tree";
  from: string;
  local: string;
  connectFrom: string;
  connectTo: string;
  as: string;
  maxDepth?: number;
  filter?: Document;
}

/** Internal form of a query. It is optimized first and turned into Mongo stages last. */
export type Stage =
  | { kind: "match"; filter: Document }
  | JoinStage
  | TreeStage
  | { kind: "union"; from: string; sub: Stage[] }
  | { kind: "facet"; facets: Record<string, Stage[]> }
  | { kind: "sample"; n: number }
  | { kind: "sort"; by: Record<string, 1 | -1> }
  | { kind: "skip"; n: number }
  | { kind: "limit"; n: number }
  | { kind: "pick"; paths: string[] }
  | { kind: "omit"; paths: string[] }
  | { kind: "set"; fields: Document }
  | { kind: "unwind"; path: string; keepEmpty: boolean; index?: string }
  | {
      /** Ready-made Mongo stages (group, bucket, window, ...) with what the optimizer must know about them. */
      kind: "ops";
      stages: Document[];
      /** Fields read; absent when unknown. */
      reads?: string[];
      /** Only the stage's own output remains, as after a group. */
      replaces?: boolean;
      keepsCount?: boolean;
    }
  | { kind: "raw"; stage: Document };

export const rootOf = (path: string): string => path.split(".")[0]!;

/** Drops paths already covered by a parent: Mongo rejects `orders` next to `orders.total`. */
export const dedupePaths = (paths: string[]): string[] =>
  [...new Set(paths)].filter((p, _, all) => !all.some((other) => p.startsWith(`${other}.`)));

export function compile(stages: Stage[]): Document[] {
  const out: Document[] = [];
  const nullable = new Set<string>();
  for (const s of stages) {
    switch (s.kind) {
      case "match":
        out.push({ $match: s.filter });
        break;
      case "sort":
        out.push({ $sort: s.by });
        break;
      case "skip":
        out.push({ $skip: s.n });
        break;
      case "limit":
        out.push({ $limit: s.n });
        break;
      case "set":
        out.push({ $set: s.fields });
        break;
      case "unwind":
        out.push({
          $unwind: s.keepEmpty || s.index
            ? {
                path: `$${s.path}`,
                ...(s.index ? { includeArrayIndex: s.index } : {}),
                ...(s.keepEmpty ? { preserveNullAndEmptyArrays: true } : {}),
              }
            : `$${s.path}`,
        });
        break;
      case "ops":
        out.push(...s.stages);
        break;
      case "sample":
        out.push({ $sample: { size: s.n } });
        break;
      case "union":
        out.push({ $unionWith: { coll: s.from, pipeline: compile(s.sub) } });
        break;
      case "facet":
        out.push({ $facet: Object.fromEntries(Object.entries(s.facets).map(([name, sub]) => [name, compile(sub)])) });
        break;
      case "tree":
        out.push({
          $graphLookup: {
            from: s.from,
            startWith: `$${s.local}`,
            connectFromField: s.connectFrom,
            connectToField: s.connectTo,
            as: s.as,
            depthField: "depth",
            ...(s.maxDepth !== undefined ? { maxDepth: s.maxDepth } : {}),
            ...(s.filter ? { restrictSearchWithMatch: s.filter } : {}),
          },
        });
        break;
      case "raw":
        out.push(s.stage);
        break;
      case "omit":
        out.push({ $project: Object.fromEntries(dedupePaths(s.paths).map((p) => [p, 0])) });
        break;
      case "pick": {
        const paths = dedupePaths(s.paths);
        const project: Document = Object.fromEntries(paths.map((p) => [p, 1]));
        if (!paths.some((p) => rootOf(p) === "_id")) project._id = 0;
        out.push({ $project: project });
        // Picking `user.name` from `user: null` would drop `user` altogether; put the null back.
        const lost = new Set(paths.filter((p) => p.includes(".")).map(rootOf).filter((r) => nullable.has(r)));
        if (lost.size) out.push({ $set: Object.fromEntries([...lost].map((r) => [r, { $ifNull: [`$${r}`, null] }])) });
        break;
      }
      case "join": {
        const pipeline = compile(s.sub);
        out.push({
          $lookup: {
            from: s.from,
            localField: s.local,
            foreignField: s.foreign,
            as: s.as,
            ...(pipeline.length ? { pipeline } : {}),
          },
        });
        if (s.single && s.required) out.push({ $unwind: `$${s.as}` });
        else if (s.single) {
          nullable.add(s.as);
          out.push({ $set: { [s.as]: { $ifNull: [{ $first: `$${s.as}` }, null] } } });
        } else if (s.required) out.push({ $match: { [s.as]: { $ne: [] } } });
        break;
      }
    }
  }
  return out;
}

/** Every other collection a query reads, for cache invalidation. */
export function collectionsIn(stages: Stage[]): string[] {
  const found = new Set<string>();
  const scanRaw = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(scanRaw);
    if (typeof value !== "object" || value === null) return;
    for (const [key, v] of Object.entries(value)) {
      if ((key === "from" || key === "coll" || key === "$unionWith") && typeof v === "string") found.add(v);
      scanRaw(v);
    }
  };
  for (const s of stages) {
    if (s.kind === "tree") found.add(s.from);
    else if (s.kind === "facet") {
      for (const sub of Object.values(s.facets)) for (const c of collectionsIn(sub)) found.add(c);
    } else if (s.kind === "join" || s.kind === "union") {
      found.add(s.from);
      for (const c of collectionsIn(s.sub)) found.add(c);
    } else if (s.kind === "raw") scanRaw(s.stage);
  }
  return [...found];
}
