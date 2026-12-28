import type { ExplainSummary } from "../../../src/explain.js";
import { filterPaths } from "../../../src/filter.js";
import type { Stage } from "../../../src/stages.js";
import type { Info } from "../shared/schema.js";
import type { Outcome } from "./engine.js";

type Named = Extract<Stage, { kind: "join" | "tree" }>;

const list = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
const isJoin = (s: Stage): s is Named => s.kind === "join" || s.kind === "tree";
const NAMES: Partial<Record<Stage["kind"], string>> = { match: "filter", sort: "sort", skip: "skip", limit: "limit", sample: "sample" };

/** What the optimizer changed, in plain words, by comparing the stages before and after. */
export function changes(written: Stage[], optimized: Stage[], where = ""): string[] {
  const out: string[] = [];
  const inside = where ? ` (inside ${where})` : "";
  const matches = (s: Stage[]) => s.filter((x) => x.kind === "match").length;
  if (matches(optimized) < matches(written)) out.push(`Combined ${matches(written)} filters into ${matches(optimized)}${inside}`);

  for (const join of written.filter(isJoin)) {
    const now = optimized.find((s): s is Named => isJoin(s) && s.as === join.as);
    const label = `"${join.as}"`;
    if (!now) {
      out.push(`Removed the join ${label}: nothing reads it${inside}`);
      continue;
    }
    const before = (stages: Stage[], at: Stage) => stages.slice(0, stages.indexOf(at)).map((s) => NAMES[s.kind]).filter((n) => n !== undefined);
    const already = before(written, join);
    const moved = [...new Set(before(optimized, now))].filter((n) => !already.includes(n));
    if (moved.length) out.push(`Moved ${list(moved)} before the join ${label}, so fewer documents are joined${inside}`);
    if (join.kind === "join" && now.kind === "join") {
      const [was, is] = [join.sub.at(-1), now.sub.at(-1)];
      if (is?.kind === "pick" && (was?.kind !== "pick" || now.sub.length > join.sub.length)) {
        out.push(`Reads only ${list(is.paths)} from ${label}${inside}`);
      }
      out.push(...changes(join.sub, now.sub, label));
    }
  }
  if (!written.some(isJoin) && written.some((s, i) => s.kind === "sort" && written.slice(i).some((x) => x.kind === "match"))) {
    out.push(`Moved the filter before the sort${inside}`);
  }
  for (const [i, s] of written.entries()) {
    const now = optimized.filter((x) => x.kind === s.kind)[written.slice(0, i).filter((x) => x.kind === s.kind).length];
    if (s.kind === "facet" && now?.kind === "facet") {
      for (const [name, sub] of Object.entries(s.facets)) out.push(...changes(sub, now.facets[name]!, `"${name}"`));
    }
    if (s.kind === "union" && now?.kind === "union") out.push(...changes(s.sub, now.sub, `union with ${s.from}`));
  }
  return out;
}

export interface Advice {
  title: string;
  why: string;
  code?: string;
}

/** Suggestions for the query that just ran. */
export function advise(info: Info, outcome: Outcome, explain?: ExplainSummary): Advice[] {
  const { query, trips } = outcome;
  if (!query) return [];
  const out: Advice[] = [];
  const stages = query.optimized;
  const has = (kind: Stage["kind"]) => stages.some((s) => s.kind === kind);
  const keys = (info.tables[query.table]?.indexes ?? []).map((ix) => Object.keys(ix.key));
  const startsIndex = (path: string) => keys.some((k) => k[0] === path);

  const first = stages[0];
  const paths = first?.kind === "match" ? filterPaths(first.filter).filter((p) => !p.startsWith("$")) : [];
  if (paths.length && !paths.some(startsIndex)) {
    out.push({
      title: `Add an index on ${paths[0]}`,
      why: `The filter on ${list(paths)} has no index, so MongoDB reads every document of ${query.table}.`,
      code: paths[0]!.includes(".") ? `indexes: [{ fields: [${JSON.stringify(paths[0])}] }]` : `${paths[0]}: t.….index()`,
    });
  }
  const sortAt = stages.findIndex((s) => s.kind === "sort");
  const sort = stages[sortAt];
  if (sort?.kind === "sort" && stages.slice(0, sortAt).every((s) => s.kind === "match")) {
    const by = Object.keys(sort.by);
    const covered = keys.some((k) => {
      // Fields compared by equality may stand before the sort fields in the index.
      const at = k.indexOf(by[0]!);
      return at >= 0 && k.slice(0, at).every((p) => paths.includes(p)) && by.every((p, i) => k[at + i] === p);
    });
    if (!covered) {
      const fields = [...paths.filter((p) => !by.includes(p)), ...by.map((p) => (sort.by[p] === -1 ? `-${p}` : p))];
      out.push({
        title: "Let an index do the sorting",
        why: "Without it MongoDB collects and sorts all matching documents in memory.",
        code: `indexes: [{ fields: ${JSON.stringify(fields)} }]`,
      });
    }
  }
  if (JSON.stringify(first?.kind === "match" ? first.filter : {}).includes('"$options":"i"')) {
    out.push({ title: "like cannot use an index well", why: "For large tables prefer startsWith, or a t.string().text() field with .search().", code: `.match({ name: { startsWith: "A" } })` });
  }
  const docs = trips[0]?.docs.length ?? 0;
  if ((docs >= 100 || trips[0]?.truncated) && !has("limit")) {
    out.push({ title: "Return fewer documents", why: `${trips[0]?.truncated ? "More than " : ""}${docs} documents came back at once.`, code: ".paginate({ page: 1, limit: 20 })" });
  }
  if (stages.some(isJoin) && !has("pick") && !stages.some((s) => s.kind === "ops" && s.replaces) && !has("facet")) {
    out.push({ title: "Pick only the fields you need", why: "The joined documents are returned with all their fields.", code: '.pick("_id", …)' });
  }
  const skip = stages.find((s) => s.kind === "skip");
  if (skip?.kind === "skip" && skip.n >= 1000) {
    out.push({ title: "Large skips are slow", why: "MongoDB still walks over every skipped document. Filter from the last one you showed instead.", code: ".match({ _id: { gt: lastId } }).sort(\"_id\")" });
  }
  const heavy = has("facet") || stages.some((s) => s.kind === "ops" && s.replaces) || (trips[0]?.ms ?? 0) > 100;
  if (heavy && !query.cached) {
    out.push({ title: "Cache this result", why: "Reports rarely need to be recalculated for every visitor.", code: ".cache(30)" });
  }
  if (has("raw")) out.push({ title: "raw() turns off checks", why: "Field names after it are not verified, and the optimizer does not look past it." });
  for (const warning of explain?.warnings ?? []) {
    // The first two have their own, more specific advice above.
    if (warning.startsWith("Join with")) out.push({ title: "A join has no index", why: `${warning}.`, code: "await db.createIndexes()" });
  }
  return out;
}

const OPS: Record<string, string> = {
  $group: "group", $bucket: "bucket", $bucketAuto: "bucket", $setWindowFields: "window",
  $densify: "gaps", $fill: "gaps", $match: "replaceRoot", $geoNear: "near",
};

/** Ids of the features a query uses. */
export function usedFeatures(outcome: Outcome, code: string): Set<string> {
  const used = new Set<string>();
  const walk = (stages: Stage[], depth: number) => {
    for (const s of stages) {
      if (s.kind === "ops") used.add(OPS[Object.keys(s.stages[0]!)[0]!] ?? "group");
      else if (s.kind === "match" && s.filter.$text) used.add("search");
      else used.add(s.kind === "omit" ? "pick" : s.kind === "skip" ? "limit" : s.kind);
      if (s.kind === "join") {
        if (depth > 0) used.add("nested");
        walk(s.sub, depth + 1);
      }
      if (s.kind === "union") walk(s.sub, 0);
      if (s.kind === "facet") for (const sub of Object.values(s.facets)) walk(sub, 0);
    }
  };
  if (outcome.query) walk(outcome.query.stages, 0);
  if (outcome.query?.cached) used.add("cache");
  if (/\)\s*\.paginate\s*\(/.test(code)) used.add("paginate");
  return used;
}
