import type { Document } from "mongodb";
import { readsOf } from "./expr.js";
import { filterPaths, filterRoots } from "./filter.js";
import { type JoinStage, type Stage, type TreeStage, dedupePaths, rootOf } from "./stages.js";

/**
 * Rewrites a query so it does less work while returning the same documents:
 *  - filters run before joins and sorts, next to other filters
 *  - joins run after sort/skip/limit, so only the returned page is joined
 *  - only the fields of a joined table that are used later are read inside the join
 *  - joins whose result is never used are removed
 */
export function optimize(stages: Stage[]): Stage[] {
  return selectInsideJoins(reorder(stages)).map((s) => {
    if (s.kind === "join" || s.kind === "union") return { ...s, sub: optimize(s.sub) };
    if (s.kind === "facet") {
      return { ...s, facets: Object.fromEntries(Object.entries(s.facets).map(([k, sub]) => [k, optimize(sub)])) };
    }
    return s;
  });
}

const sortRoots = (s: Extract<Stage, { kind: "sort" }>) => new Set(Object.keys(s.by).map(rootOf));

function reorder(input: Stage[]): Stage[] {
  const stages = [...input];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i + 1 < stages.length; i++) {
      const next = combine(stages[i]!, stages[i + 1]!);
      if (!next) continue;
      stages.splice(i, 2, ...next);
      changed = true;
    }
  }
  return stages;
}

/** Better form of two neighbours, or undefined to leave them. Each stage only ever moves one way, so this ends. */
function combine(a: Stage, b: Stage): Stage[] | undefined {
  if (a.kind === "match" && b.kind === "match") return [{ kind: "match", filter: mergeFilters(a.filter, b.filter) }];
  const bTakesSome = b.kind === "skip" || b.kind === "limit" || b.kind === "sample";

  // Projections move to the end. Anything after them can only read fields they kept.
  // This also keeps the key a later join needs, even when the user did not pick it.
  if (a.kind === "pick" || a.kind === "omit") {
    if (b.kind === "match" || b.kind === "sort" || bTakesSome) return [b, a];
    if (b.kind === "join" || b.kind === "tree") return [b, a.kind === "pick" ? { ...a, paths: [...a.paths, b.as] } : a];
    return undefined;
  }

  if (a.kind === "sort" && b.kind === "match") return [b, a];

  if (a.kind === "join" || a.kind === "tree") {
    if (b.kind === "match") return filterRoots(b.filter).has(a.as) ? undefined : [b, a];
    if (a.kind === "join" && a.required) return undefined; // it changes the number of documents
    if (bTakesSome) return [b, a];
    if (b.kind === "sort") return sortRoots(b).has(a.as) ? undefined : [b, a];
  }
  return undefined;
}

export function mergeFilters(a: Document, b: Document): Document {
  if (Object.keys(b).some((k) => k in a)) return { $and: [a, b] };
  return { ...a, ...b };
}

function selectInsideJoins(input: Stage[]): Stage[] {
  const stages = [...input];
  for (let i = stages.length - 1; i >= 0; i--) {
    const join = stages[i]!;
    if (join.kind !== "join" && join.kind !== "tree") continue;
    const use = usage(stages, i, join);
    if (!use) continue;
    const wanted = dedupePaths([...use.kept, ...use.onTheWay]);

    if (!wanted.length) {
      if (!use.unwound && !(join.kind === "join" && join.required)) stages.splice(i, 1);
      continue;
    }
    if (join.kind === "tree" || wanted.includes(join.as)) continue;
    const paths = wanted.map((p) => p.slice(join.as.length + 1));
    if (paths.some((p) => /^\d/.test(p))) continue; // `orders.0.total` counts positions of the whole list
    stages[i] = { ...join, sub: [...join.sub, { kind: "pick", paths }] };

    const last = stages[use.at]!;
    if (last.kind === "pick" && !use.onTheWay.length) {
      stages[use.at] = { ...last, paths: [...last.paths.filter((p) => rootOf(p) !== join.as), join.as] };
    }
  }
  return stages;
}

interface Usage {
  /** The stage after which nothing else of the joined data exists. */
  at: number;
  /** Paths of the join that stage reads. */
  kept: string[];
  /** Paths read by stages before it. */
  onTheWay: string[];
  /** The list decides how many documents there are. */
  unwound: boolean;
}

/** How the joined data is used later, or undefined when it (or part of it) may reach the result unseen. */
function usage(stages: Stage[], from: number, join: JoinStage | TreeStage): Usage | undefined {
  const mine = (paths: string[]) => paths.filter((p) => rootOf(p) === join.as);
  const onTheWay: string[] = [];
  let unwound = false;
  for (let at = from + 1; at < stages.length; at++) {
    const s = stages[at]!;
    switch (s.kind) {
      case "pick":
        return { at, kept: mine(s.paths), onTheWay, unwound };
      case "ops":
        if (!s.reads) return undefined;
        if (s.replaces) return { at, kept: mine(s.reads), onTheWay, unwound };
        onTheWay.push(...mine(s.reads));
        break;
      case "skip":
      case "limit":
      case "sample":
        break;
      case "join":
      case "tree":
        onTheWay.push(...mine([s.local]));
        break;
      case "match":
        onTheWay.push(...mine(filterPaths(s.filter)));
        break;
      case "sort":
        onTheWay.push(...mine(Object.keys(s.by)));
        break;
      case "unwind":
        if (s.path === join.as) unwound = true;
        else onTheWay.push(...mine([s.path]));
        break;
      case "set": {
        const reads = readsOf(s.fields);
        if (!reads || mine(Object.keys(s.fields)).length) return undefined;
        onTheWay.push(...mine(reads));
        break;
      }
      default:
        return undefined;
    }
  }
  return undefined;
}

/** Stages needed only to count the results: trailing work that keeps the number of documents is dropped. */
export function forCount(stages: Stage[]): Stage[] {
  const out = optimize(stages);
  while (out.length) {
    const last = out[out.length - 1]!;
    const keepsCount =
      last.kind === "sort" || last.kind === "pick" || last.kind === "omit" || last.kind === "set" || last.kind === "tree" ||
      (last.kind === "join" && !last.required) || (last.kind === "ops" && last.keepsCount === true);
    if (!keepsCount) break;
    out.pop();
  }
  return out;
}
