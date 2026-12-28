import type { FieldJson, SchemaJson } from "../shared/schema.js";

export interface Feature {
  id: string;
  name: string;
  hint: string;
  /** A query for the current schema; missing when the schema has nothing to show it with. */
  code?: string;
  /** Why there is no example. */
  needs?: string;
}

interface Ref { table: string; path: string; to: string; many: boolean }

const isScalar = (f: FieldJson) => !f.ref && ["string", "number", "date", "boolean"].includes(f.kind);

function refs(schema: SchemaJson): Ref[] {
  const walk = (table: string, path: string, f: FieldJson, many: boolean): Ref[] =>
    f.ref ? [{ table, path, to: f.ref, many }]
      : f.inner ? walk(table, path, f.inner, true)
        : Object.entries(f.shape ?? {}).flatMap(([k, c]) => walk(table, `${path}.${k}`, c, many));
  return Object.entries(schema).flatMap(([table, def]) => Object.entries(def.shape).flatMap(([k, f]) => walk(table, k, f, false)));
}

/** Writes example queries that fit whatever schema is connected. */
export function features(schema: SchemaJson): Feature[] {
  const all = refs(schema);
  const names = Object.keys(schema);
  const field = (table: string, test: (f: FieldJson, name: string) => boolean) =>
    Object.entries(schema[table]!.shape).find(([name, f]) => name !== "_id" && test(f, name))?.[0];
  const text = (t: string) => field(t, (f) => f.kind === "string" && !f.ref && !f.values) ?? field(t, isScalar) ?? "_id";
  const num = (t: string) => field(t, (f) => f.kind === "number");
  const date = (t: string) => field(t, (f) => f.kind === "date");
  const choice = (t: string) => field(t, (f) => !!f.values) ?? field(t, (f) => f.kind === "string" && !f.ref);
  const plain = (t: string, u: string) => all.filter((r) => (r.table === t && r.to === u) || (r.table === u && r.to === t)).length === 1;
  const q = JSON.stringify;

  // The table with a number, a date and a choice makes the best reports.
  const score = (t: string) => (num(t) ? 2 : 0) + (date(t) ? 2 : 0) + (field(t, (f) => !!f.values) ? 1 : 0) + all.filter((r) => r.table === t).length / 10;
  const main = [...names].sort((a, b) => score(b) - score(a))[0]!;
  const [n, d, c] = [num(main), date(main), choice(main)];
  const value = c ? schema[main]!.shape[c]!.values?.[0] : undefined;

  const parent = all.find((r) => r.table === main && !r.many && r.to !== main && plain(main, r.to)) ?? all.find((r) => r.to !== r.table && plain(r.table, r.to));
  const child = parent && all.find((r) => r.to === parent.table && r.table !== parent.table && r.table !== parent.to && plain(r.table, r.to) && !(r.table in schema[parent.table]!.shape));
  const joinable = parent && !(parent.table in schema[parent.to]!.shape);
  const tree = all.find((r) => r.table === r.to && !r.many);
  const lists = names.flatMap((t) => Object.entries(schema[t]!.shape).filter(([, f]) => f.kind === "array").map(([name]) => ({ t, name })))[0];
  const point = names.find((t) => field(t, (f) => f.kind === "point"));
  const searchable = names.find((t) => field(t, (f) => !!f.text));
  const other = names.find((t) => t !== main && num(t)) ?? names.find((t) => t !== main);
  const agg = `db.${main}.agg()`;
  const label = text(main);

  const make = (id: string, name: string, hint: string, code: string | false | undefined, needs?: string): Feature =>
    ({ id, name, hint, ...(code ? { code } : { needs: needs ?? "not possible with this schema" }) });

  return [
    make("nested", "Nested join", "A join inside a join, each with its own filter and limit", !!joinable && !!child &&
      `// ${parent.to} → ${parent.table} → ${child.table}
db.${parent.to}.agg()
  .join(${q(parent.table)}, (o) => o.sort(${q(`-${date(parent.table) ?? "_id"}`)}).limit(3).join(${q(child.table)}))
  .sort(${q(text(parent.to))}, "_id")
  .limit(5)
  .pick(${q(text(parent.to))}, ${q(`${parent.table}.${num(parent.table) ?? text(parent.table)}`)}, ${q(`${parent.table}.${child.table}.${text(child.table)}`)})`,
      "needs three linked tables"),
    make("match", "Filter", "Short operators such as gte, between and like", n
      ? `${agg}\n  .match({ ${n}: { gte: 100 }${c && value ? `, ${c}: ${q(value)}` : ""} })\n  .limit(10)`
      : `${agg}\n  .match({ ${label}: { exists: true } })\n  .limit(10)`),
    make("join", "Join", "Related documents, found through t.ref()", !!parent &&
      `db.${parent.table}.agg()\n  .join(${q(parent.to)}, { as: "linked" })\n  .limit(10)\n  .pick("_id", ${q(`linked.${text(parent.to)}`)})`, "needs a t.ref()"),
    make("pick", "Pick and omit", "Return only some fields", `${agg}\n  .pick("_id"${label === "_id" ? "" : `, ${q(label)}`})\n  .limit(10)`),
    make("sort", "Sort", "A minus means largest first", `${agg}\n  .sort(${q(`-${d ?? n ?? "_id"}`)})\n  .limit(10)`),
    make("limit", "Skip and limit", "One part of a long result", `${agg}\n  .sort("_id")\n  .skipLimit({ skip: 10, limit: 10 })`),
    make("paginate", "Pages", "Data and totals in one call", `${agg}\n  .sort("-_id")\n  .paginate({ page: 1, limit: 10 })`),
    make("group", "Group", "Sums, averages, counts, per date part too", !!(n && c) &&
      `${agg}\n  .group(${q(c)}, (g) => ({ count: g.count(), sum: g.sum(${q(n)}), average: g.avg(${q(n)}) }))\n  .sort("-count")`, "needs a number field"),
    make("bucket", "Buckets", "Split numbers or dates into ranges", !!n && `${agg}\n  .bucketAuto(${q(n)}, 5, (g) => ({ count: g.count() }))`, "needs a number field"),
    make("facet", "Several results at once", "Independent results from one query", !!c &&
      `${agg}\n  .facet({\n    counts: (q) => q.countBy(${q(c)}),\n    newest: (q) => q.sort(${q(`-${d ?? "_id"}`)}).limit(3)${n ? `,\n    total: (q) => q.group(null, (g) => ({ sum: g.sum(${q(n)}) }))` : ""},\n  })`),
    make("window", "Running totals and ranks", "Calculate over neighbouring rows", !!(n && d) &&
      `${agg}\n  .group(${q(`${d}:month`)}, (g) => ({ sum: g.sum(${q(n)}) }))\n  .window({ sort: ${q(d)} }, (w) => ({ soFar: w.sum("sum", "running"), before: w.shift("sum", -1) }))\n  .sort(${q(d)})`, "needs a number and a date field"),
    make("set", "Calculated fields", "Numbers, text, dates and conditions", !!n &&
      `${agg}\n  .set((e) => ({\n    withTax: e.round(e.multiply(${q(n)}, 1.18), 2),\n    size: e.if({ ${n}: { gte: 1000 } }, e.value("big"), e.value("small")),\n  }))\n  .limit(10)\n  .pick("_id", ${q(n)}, "withTax", "size")`, "needs a number field"),
    make("unwind", "Lists to rows", "One row per list item", !!lists && `db.${lists.t}.agg()\n  .unwind(${q(lists.name)}, { index: "position" })\n  .limit(10)`, "needs a list field"),
    make("tree", "Trees", "All parents or children at any level", !!tree && `db.${tree.table}.agg()\n  .descendants()\n  .pick(${q(text(tree.table))}, ${q(`descendants.${text(tree.table)}`)}, "descendants.depth")`, "needs a t.ref() to the same table"),
    make("union", "Union", "Append another table", !!other && `db.${main}.agg().pick("_id")\n  .limit(3)\n  .union(${q(other)}, (o) => o.pick("_id").limit(3))`, "needs two tables"),
    make("sample", "Random documents", "A quick look at the data", `${agg}\n  .sample(5)`),
    make("cache", "Cache", "Run it twice: the second answer comes from memory", c
      ? `${agg}\n  .countBy(${q(c)})\n  .cache(30)` : `${agg}\n  .limit(10)\n  .cache(30)`),
    make("gaps", "Fill gaps", "Add missing days, months or numbers", !!(n && d) &&
      `${agg}\n  .set((e) => ({ week: e.startOf(${q(d)}, "week") }))\n  .group("week", (g) => ({ sum: g.sum(${q(n)}) }))\n  .densify("week", { step: 1, unit: "week" })\n  .fill({ fields: { sum: { value: 0 } } })\n  .sort("week")`, "needs a number and a date field"),
    make("replaceRoot", "Embedded object as document", "Continue with a part of the document", (() => {
      const found = names.flatMap((t) => Object.entries(schema[t]!.shape).filter(([, f]) => f.kind === "object").map(([name]) => ({ t, name })))[0];
      return found && `db.${found.t}.agg()\n  .replaceRoot(${q(found.name)})\n  .limit(10)`;
    })(), "needs a t.object() field"),
    make("search", "Text search", "Words in .text() fields", !!searchable && `db.${searchable}.agg()\n  .search("word")\n  .sort("-score")\n  .limit(10)`, "needs a t.string().text() field"),
    make("near", "Nearby places", "Nearest first, with the distance", !!point && `db.${point}.agg()\n  .near(${q(field(point, (f) => f.kind === "point")!)}, [77.2, 28.6])\n  .limit(10)`, "needs a t.point() field"),
    make("raw", "Raw stages", "Anything MongoDB offers", c ? `${agg}\n  .raw({ $sortByCount: ${q(`$${c}`)} })` : `${agg}\n  .raw({ $count: "documents" })`),
  ];
}
