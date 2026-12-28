import type { AggregateOptions, AggregationCursor, Db as MongoDb, Document } from "mongodb";
import type { QueryCache } from "./cache.js";
import { QueryError, suggest } from "./errors.js";
import { type ExplainSummary, summarize } from "./explain.js";
import { type AnyField, type Point, type Shape, mapShape, resolve, t } from "./field.js";
import { type Scope, compileFilter, lookup } from "./filter.js";
import { ExprTools, Expression, type Unit, readsOf } from "./expr.js";
import { forCount, mergeFilters, optimize } from "./optimize.js";
import { type Stage, collectionsIn, compile, dedupePaths, rootOf } from "./stages.js";
import { type Registry, collectionName, refsOf, relationsOf } from "./table.js";
import { GroupTools, WindowTools, sortSpec } from "./tools.js";
import type {
  Accumulated, Accumulator, DateBucket, DocOf, Filter, GroupKey, Grouped, IsMany, JoinTarget, Joined, Loose, OmitPaths,
  PathValue, Paths, PathsTo, PickPaths, Simplify, SortKey, Unwind, ViaOf, WindowValue,
} from "./types.js";

/** What a query needs from the database object. */
export interface Runtime {
  tables: Registry;
  cache: QueryCache;
  slowMs?: number;
  onSlow: (info: SlowQuery) => void;
  mongo(): MongoDb;
}

export interface SlowQuery {
  table: string;
  ms: number;
  pipeline: Document[];
}

export interface Page<D> {
  data: D[];
  total: number;
  page: number;
  limit: number;
  pages: number;
  hasNext: boolean;
}

export interface JoinOptions<As extends string, Via extends string, One extends boolean, Req extends boolean> {
  /** Name of the new field. Default: the table name. */
  as?: As;
  /** Which relation to use when two tables are linked more than once. */
  via?: Via;
  /** Return only the first match instead of a list. */
  one?: One;
  /** Drop documents that have no match. */
  required?: Req;
}

export interface TreeOptions<Doc, As extends string> {
  /** Name of the new field. */
  as?: As;
  /** Which reference to follow, when the table has several to itself. */
  via?: Paths<Doc>;
  /** 0 stops after the direct parents or children. */
  maxDepth?: number;
  /** Only walk through documents that match. */
  match?: Filter<Doc>;
}

interface State {
  stages: Stage[];
  /** Fields visible to the next step. */
  scope: Scope;
  /** Like `scope`, but ignoring pick/omit: a join may use a key the user did not pick. */
  full: Scope;
  /** Original path -> current name of group keys, so `items.productId` can still be joined as `productId`. */
  renamed: Record<string, string>;
  cacheSeconds?: number;
}

export interface AnyAgg {
  /** Types only. */
  readonly _doc: unknown;
  readonly state: State;
}

const BUCKETS: Record<DateBucket, string> = {
  year: "%Y",
  month: "%Y-%m",
  week: "%G-W%V",
  day: "%Y-%m-%d",
  hour: "%Y-%m-%dT%H",
};

const wholeNumber = (name: string, n: number, min: number): number => {
  if (!Number.isInteger(n) || n < min) throw new QueryError(`${name} must be a whole number >= ${min}, got ${n}`);
  return n;
};

/**
 * A chainable aggregation. Every method returns a new query, so a base query can be reused safely.
 * Nothing is sent to MongoDB until `run`, `first`, `count`, `paginate`, `stream` or `explain`.
 */
export class Agg<R extends Registry, T extends keyof R & string, D> {
  declare readonly _doc: D;

  constructor(
    private readonly rt: Runtime,
    private readonly table: T,
    /** @internal */
    readonly state: State,
  ) {}

  /** @internal */
  static start(rt: Runtime, table: string): Agg<any, any, any> {
    const scope = { shape: rt.tables[table]!.shape as Shape, open: false };
    return new Agg(rt, table, { stages: [], scope, full: scope, renamed: {} });
  }

  private next<D2>(stage: Stage, scope: Scope = this.state.scope, full: Scope = this.state.full): Agg<R, T, D2> {
    return new Agg(this.rt, this.table, { ...this.state, stages: [...this.state.stages, stage], scope, full });
  }

  /** Keep documents that fit the filter: `{ status: "paid", total: { gte: 100 } }`. */
  match(filter: Filter<D>): Agg<R, T, D> {
    const compiled = compileFilter(filter, this.state.scope);
    if (!Object.keys(compiled).length) return this;
    return this.next({ kind: "match", filter: compiled });
  }

  /** Apply `fn` only when `condition` is truthy. Meant for optional filters. */
  when<C>(condition: C, fn: (q: Agg<R, T, D>, value: NonNullable<C>) => Agg<R, T, D>): Agg<R, T, D> {
    return condition ? fn(this, condition as NonNullable<C>) : this;
  }

  /**
   * Add documents of a related table. The relation comes from `t.ref()`, in either direction.
   * The callback shapes the joined documents and may join further tables (nested join).
   */
  join<
    To extends JoinTarget<R, T>,
    As extends string = To,
    Via extends ViaOf<R, T, To> = ViaOf<R, T, To>,
    One extends boolean = false,
    Req extends boolean = false,
  >(
    target: To,
    options?: JoinOptions<As, Via, One, Req>,
  ): Agg<R, T, Simplify<Omit<D, As> & { [K in As]: Joined<DocOf<R, To>, IsMany<R, T, To, Via>, One, Req> }>>;
  join<
    To extends JoinTarget<R, T>,
    Q extends AnyAgg,
    As extends string = To,
    Via extends ViaOf<R, T, To> = ViaOf<R, T, To>,
    One extends boolean = false,
    Req extends boolean = false,
  >(
    target: To,
    build: (q: Agg<R, To, DocOf<R, To>>) => Q,
    options?: JoinOptions<As, Via, One, Req>,
  ): Agg<R, T, Simplify<Omit<D, As> & { [K in As]: Joined<Q["_doc"], IsMany<R, T, To, Via>, One, Req> }>>;
  join(target: string, a?: unknown, b?: unknown): any {
    const build = typeof a === "function" ? (a as (q: Agg<any, any, any>) => AnyAgg) : undefined;
    const options = ((build ? b : a) ?? {}) as JoinOptions<string, string, boolean, boolean>;
    const { tables } = this.rt;

    const all = relationsOf(tables, this.table);
    const candidates = all.filter((r) => r.target === target);
    if (!candidates.length) {
      const names = [...new Set(all.map((r) => r.target))];
      throw new QueryError(`No relation between "${this.table}" and "${target}"; add a t.ref(). ${suggest(target, names)}`);
    }
    const matching = options.via ? candidates.filter((r) => r.via === options.via) : candidates;
    if (matching.length !== 1) {
      const list = candidates.map((r) => `"${r.via}"`).join(", ");
      throw new QueryError(
        options.via
          ? `Unknown via "${options.via}" for "${target}". Use one of: ${list}`
          : `"${this.table}" and "${target}" are linked more than once. Pass { via } with one of: ${list}`,
      );
    }
    return this.addJoin(target, matching[0]!, build, options);
  }

  /**
   * Join any table on fields you name, for tables that are not linked with `t.ref()`.
   * Returns a list unless `one` is set. Index the foreign field.
   */
  joinOn<To extends keyof R & string, As extends string = To, One extends boolean = false, Req extends boolean = false>(
    target: To,
    on: { local: Paths<D>; foreign: Paths<DocOf<R, To>> },
    options?: Omit<JoinOptions<As, never, One, Req>, "via">,
  ): Agg<R, T, Simplify<Omit<D, As> & { [K in As]: Joined<DocOf<R, To>, true, One, Req> }>>;
  joinOn<To extends keyof R & string, Q extends AnyAgg, As extends string = To, One extends boolean = false, Req extends boolean = false>(
    target: To,
    on: { local: Paths<D>; foreign: Paths<DocOf<R, To>> },
    build: (q: Agg<R, To, DocOf<R, To>>) => Q,
    options?: Omit<JoinOptions<As, never, One, Req>, "via">,
  ): Agg<R, T, Simplify<Omit<D, As> & { [K in As]: Joined<Q["_doc"], true, One, Req> }>>;
  joinOn(target: string, on: { local: string; foreign: string }, a?: unknown, b?: unknown): any {
    const build = typeof a === "function" ? (a as (q: Agg<any, any, any>) => AnyAgg) : undefined;
    const shape = this.tableShape(target);
    lookup(this.state.full, on.local, "joinOn");
    lookup({ shape, open: false }, on.foreign, `joinOn("${target}")`);
    return this.addJoin(target, { ...on, many: true }, build, ((build ? b : a) ?? {}) as JoinOptions<string, string, boolean, boolean>);
  }

  /**
   * Everything above in a tree, e.g. all parent categories. Follows a `t.ref()` to the same table.
   * The list has no fixed order; `depth` is 0 for the direct parent.
   */
  ancestors<As extends string = "ancestors">(options?: TreeOptions<DocOf<R, T>, As>): Agg<R, T, Simplify<Omit<D, As> & { [K in As]: Simplify<DocOf<R, T> & { depth: number }>[] }>> {
    return this.tree("ancestors", options);
  }

  /** Everything below in a tree, at any level. Follows a `t.ref()` to the same table. */
  descendants<As extends string = "descendants">(options?: TreeOptions<DocOf<R, T>, As>): Agg<R, T, Simplify<Omit<D, As> & { [K in As]: Simplify<DocOf<R, T> & { depth: number }>[] }>> {
    return this.tree("descendants", options);
  }

  private tree(direction: "ancestors" | "descendants", options: TreeOptions<any, string> = {}): any {
    const shape = this.tableShape(this.table);
    const refs = refsOf(shape).filter((r) => r.to === this.table && (!options.via || r.path === options.via));
    if (refs.length !== 1) {
      const all = refsOf(shape).filter((r) => r.to === this.table).map((r) => r.path);
      throw new QueryError(all.length ? `Pass { via } with one of: ${all.join(", ")}` : `"${this.table}" has no t.ref() to itself`);
    }
    const as = this.newField(options.as ?? direction);
    if (Object.hasOwn(shape, "depth")) throw new QueryError(`${direction} adds a field "depth", which "${this.table}" already has`);
    const parent = refs[0]!.path;
    const [local, connectFrom, connectTo] = direction === "ancestors" ? [parent, parent, "_id"] : ["_id", "_id", parent];
    if (!this.state.full.open && !resolve(this.state.full.shape, local)) {
      throw new QueryError(`Cannot find ${direction}: the field "${local}" is no longer available at this step`);
    }
    if (options.maxDepth !== undefined) wholeNumber("maxDepth", options.maxDepth, 0);
    const field = t.array(t.object({ ...shape, depth: t.number() }));
    const add = (s: Scope): Scope => ({ ...s, shape: { ...s.shape, [as]: field } });
    return this.next(
      {
        kind: "tree", from: collectionName(this.rt.tables, this.table), local, connectFrom, connectTo, as,
        ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
        ...(options.match ? { filter: compileFilter(options.match, { shape, open: false }) } : {}),
      },
      add(this.state.scope),
      add(this.state.full),
    );
  }

  private tableShape(name: string): Shape {
    const { tables } = this.rt;
    if (!Object.hasOwn(tables, name)) throw new QueryError(`Unknown table "${name}". ${suggest(name, Object.keys(tables))}`);
    return tables[name]!.shape;
  }

  /** Checks the name of a field a step wants to add. */
  private newField(name: string): string {
    if (name === "" || name.includes(".") || name.startsWith("$")) throw new QueryError(`Invalid field name "${name}"`);
    if (Object.hasOwn(this.state.full.shape, name)) throw new QueryError(`The field "${name}" already exists; choose another name`);
    return name;
  }

  private sortKeys(keys: readonly string[]): Record<string, 1 | -1> {
    return sortSpec([...keys], (path) => void lookup(this.state.scope, path, "sort"));
  }

  private exprTools(): ExprTools<D> {
    return new ExprTools<D>(this.state.scope);
  }

  private groupTools(): GroupTools<D> {
    return new GroupTools<D>((path, where) => this.scalar(path, where), this.exprTools());
  }

  private addJoin(
    target: string,
    relation: { local: string; foreign: string; many: boolean },
    build: ((q: Agg<any, any, any>) => AnyAgg) | undefined,
    options: JoinOptions<string, string, boolean, boolean>,
  ): any {
    const { tables } = this.rt;
    const as = options.as ?? target;
    if (as === "" || as.includes(".") || as.startsWith("$")) throw new QueryError(`Invalid join name "${as}"`);
    if (Object.hasOwn(this.state.full.shape, as)) {
      throw new QueryError(`"${this.table}" already has a field "${as}"; pass another name with { as }`);
    }
    const { full, renamed } = this.state;
    const local = resolve(full.shape, relation.local) ? relation.local : (renamed[relation.local] ?? relation.local);
    if (!full.open && !resolve(full.shape, local)) {
      throw new QueryError(`Cannot join "${target}": the field "${relation.local}" is no longer available at this step`);
    }

    const start = Agg.start(this.rt, target);
    const sub = build ? build(start) : start;
    if (!(sub instanceof Agg)) throw new QueryError(`The callback of join("${target}") must return the query`);

    const single = options.one === true || !relation.many;
    const stages = [...sub.state.stages];
    if (options.one && relation.many) stages.push({ kind: "limit", n: 1 });
    const joined = t.object(sub.state.scope.shape);
    const field: AnyField = sub.state.scope.open ? t.any() : single ? joined.nullable() : t.array(joined);
    const add = (s: Scope): Scope => ({ ...s, shape: { ...s.shape, [as]: field } });
    return this.next(
      {
        kind: "join",
        from: collectionName(tables, target),
        local,
        foreign: relation.foreign,
        as,
        sub: stages,
        single,
        required: options.required === true,
      },
      add(this.state.scope),
      add(this.state.full),
    );
  }

  /** `"name"` ascending, `"-createdAt"` descending. */
  sort(...keys: [SortKey<D>, ...SortKey<D>[]]): Agg<R, T, D> {
    const by = this.sortKeys(keys);
    if (!Object.keys(by).length) throw new QueryError("sort needs at least one field");
    return this.next({ kind: "sort", by });
  }

  skip(n: number): Agg<R, T, D> {
    return this.next({ kind: "skip", n: wholeNumber("skip", n, 0) });
  }

  limit(n: number): Agg<R, T, D> {
    return this.next({ kind: "limit", n: wholeNumber("limit", n, 1) });
  }

  /** Skip and limit together; both are mandatory. For page numbers and totals see `paginate`. */
  skipLimit({ skip, limit }: { skip: number; limit: number }): Agg<R, T, D> {
    return this.skip(skip).limit(limit);
  }

  /** Return only these fields: `.pick("name", "orders.total")`. `_id` is included only when listed. */
  pick<P extends Paths<D>>(...paths: [P, ...P[]]): Agg<R, T, Simplify<PickPaths<D, P>>> {
    if (!paths.length) throw new QueryError("pick needs at least one field");
    for (const p of paths) lookup(this.state.scope, p, "pick");
    const shape = pickShape(this.state.scope.shape, dedupePaths(paths));
    return this.next({ kind: "pick", paths }, { ...this.state.scope, shape });
  }

  /** Return everything except these fields: `.omit("password")`. */
  omit<P extends Paths<D>>(...paths: [P, ...P[]]): Agg<R, T, Simplify<OmitPaths<D, P>>> {
    if (!paths.length) throw new QueryError("omit needs at least one field");
    for (const p of paths) lookup(this.state.scope, p, "omit");
    const shape = omitShape(this.state.scope.shape, dedupePaths(paths));
    return this.next({ kind: "omit", paths }, { ...this.state.scope, shape });
  }

  /** One document per element of a list. Empty lists are dropped unless `keepEmpty`. */
  unwind<P extends PathsTo<D, readonly unknown[]>, Keep extends boolean = false, Index extends string = never>(
    path: P,
    options?: { keepEmpty?: Keep; /** New field with the position in the list, from 0. */ index?: Index },
  ): Agg<R, T, [Index] extends [never] ? Unwind<D, P, Keep> : Simplify<Unwind<D, P, Keep> & { [K in Index]: Keep extends true ? number | null : number }>> {
    const found = lookup(this.state.scope, path, "unwind");
    if (found?.viaArray) throw new QueryError(`Unwind the list around "${path}" first`);
    if (found && found.field.def.kind !== "array" && found.field.def.kind !== "any") {
      throw new QueryError(`"${path}" is not a list`);
    }
    const shape = found?.field.def.inner
      ? replaceAt(this.state.scope.shape, path.split("."), found.field.def.inner)
      : { ...this.state.scope.shape };
    const index = options?.index;
    if (index) {
      this.newField(index);
      shape[index] = t.number();
    }
    const scope = { ...this.state.scope, shape };
    return this.next({ kind: "unwind", path, keepEmpty: options?.keepEmpty === true, ...(index ? { index } : {}) }, scope, scope);
  }

  /**
   * Group and calculate: `.group("status", g => ({ total: g.sum("amount"), n: g.count() }))`.
   * Use `null` for one overall result, a list for several keys, and `"createdAt:month"` for dates
   * (UTC, unless `{ timezone: "Asia/Kolkata" }` is given).
   */
  group<const B extends GroupKey<D> = never, A extends Record<string, Accumulator<any>> = {}>(
    by: B | readonly B[] | null,
    build?: (g: GroupTools<D>) => A,
    options?: { timezone?: string },
  ): Agg<R, T, Grouped<D, B, A>> {
    const keys = by === null ? [] : typeof by === "string" ? [by as string] : [...(by as readonly string[])];
    const id: Document = {};
    const project: Document = { _id: 0 };
    const shape: Shape = {};
    const renamed: Record<string, string> = {};
    const claim = (name: string, field: AnyField) => {
      if (Object.hasOwn(shape, name)) throw new QueryError(`group would create the field "${name}" twice`);
      shape[name] = field;
    };

    for (const key of keys) {
      const [path, bucket] = key.split(":") as [string, DateBucket | undefined];
      const field = this.scalar(path, "group");
      const name = path.split(".").pop()!;
      if (bucket) {
        if (!Object.hasOwn(BUCKETS, bucket)) {
          throw new QueryError(`Unknown date part "${bucket}". ${suggest(bucket, Object.keys(BUCKETS))}`);
        }
        id[name] = { $dateToString: { date: `$${path}`, format: BUCKETS[bucket], ...(options?.timezone ? { timezone: options.timezone } : {}) } };
      } else {
        id[name] = { $ifNull: [`$${path}`, null] };
        renamed[path] = name;
        for (const [original, current] of Object.entries(this.state.renamed)) {
          if (current === path) renamed[original] = name;
        }
      }
      claim(name, bucket ? t.string().nullable() : field);
      project[name] = `$_id.${name}`;
    }

    const accumulators: Document = {};
    for (const [name, acc] of Object.entries(build?.(this.groupTools()) ?? {})) {
      claim(name, acc.field);
      accumulators[name] = acc.expr;
      project[name] = 1;
    }
    if (!Object.keys(shape).length) throw new QueryError("group needs a key or a calculation");
    if (Object.hasOwn(shape, "_id")) {
      // The key itself is called _id, so it must not be excluded.
      project._id = keys.some((k) => k.split(":")[0]!.split(".").pop() === "_id") ? "$_id._id" : 1;
    }
    const scope = { shape, open: false };
    const stages = [{ $group: { _id: keys.length ? id : null, ...accumulators } }, { $project: project }];
    const grouped = this.next<Grouped<D, B, A>>({ kind: "ops", stages, reads: readsOf(stages[0]), replaces: true }, scope, scope);
    return new Agg(this.rt, this.table, { ...grouped.state, renamed });
  }

  private scalar(path: string, where: string): AnyField {
    const found = lookup(this.state.scope, path, where);
    if (found?.viaArray || found?.field.def.kind === "array") {
      throw new QueryError(`"${path}" is inside a list; call .unwind() on the list before using it in ${where}`);
    }
    return found?.field ?? t.any();
  }

  /**
   * Sort values into ranges: `.bucket("total", [0, 100, 500], (g) => ({ n: g.count() }))`.
   * Each range includes its start (returned as `from`) and excludes its end. Values outside are left out,
   * or collected under the name given as `other`.
   */
  bucket<P extends PathsTo<D, number | Date>, A extends Record<string, Accumulator<any>> = { count: Accumulator<number> }, Other extends string = never>(
    path: P,
    boundaries: readonly Loose<NonNullable<PathValue<D, P>>>[],
    build?: (g: GroupTools<D>) => A,
    options?: { other?: Other },
  ): Agg<R, T, Simplify<{ from: NonNullable<PathValue<D, P>> | Other } & Accumulated<A>>> {
    const field = this.scalar(path, "bucket");
    const limits = (boundaries as readonly unknown[]).map((b) => field.cast(b, path) as number | Date);
    if (limits.length < 2 || limits.some((l, i) => i > 0 && l <= limits[i - 1]!)) {
      throw new QueryError("bucket needs at least two boundaries, from small to large");
    }
    const { output, shape, project } = this.accumulate(build, { from: options?.other ? t.any() : field });
    // Without `other` MongoDB fails on values outside the ranges; filtering them also lets an index help.
    const inRange = { [path]: { $gte: limits[0], $lt: limits[limits.length - 1] } };
    const base = options?.other ? this : this.next<D>({ kind: "match", filter: inRange });
    const stages = [
      { $bucket: { groupBy: `$${path}`, boundaries: limits, ...(options?.other ? { default: options.other } : {}), output } },
      { $project: { _id: 0, from: "$_id", ...project } },
    ];
    return base.replaced(stages, shape);
  }

  /** Like `bucket`, but MongoDB chooses `n` ranges with about equally many documents each. */
  bucketAuto<P extends PathsTo<D, number | Date>, A extends Record<string, Accumulator<any>> = { count: Accumulator<number> }>(
    path: P,
    n: number,
    build?: (g: GroupTools<D>) => A,
  ): Agg<R, T, Simplify<{ from: PathValue<D, P>; to: PathValue<D, P> } & Accumulated<A>>> {
    const field = this.scalar(path, "bucketAuto");
    const { output, shape, project } = this.accumulate(build, { from: field, to: field });
    const stages = [
      { $bucketAuto: { groupBy: `$${path}`, buckets: wholeNumber("bucketAuto", n, 1), output } },
      { $project: { _id: 0, from: "$_id.min", to: "$_id.max", ...project } },
    ];
    return this.replaced(stages, shape);
  }

  private accumulate(build: ((g: GroupTools<D>) => Record<string, Accumulator<any>>) | undefined, shape: Shape) {
    const tools = this.groupTools();
    const output: Document = {};
    const project: Document = {};
    for (const [name, acc] of Object.entries(build ? build(tools) : { count: tools.count() })) {
      if (Object.hasOwn(shape, name)) throw new QueryError(`"${name}" is already used for the range; choose another name`);
      shape[name] = acc.field;
      output[name] = acc.expr;
      project[name] = 1;
    }
    return { output, shape, project };
  }

  /** A step whose output replaces the documents; `stages[0]` is the one that reads them. */
  private replaced(stages: Document[], shape: Shape): Agg<R, T, any> {
    const scope = { shape, open: false };
    const q = this.next({ kind: "ops", stages, reads: readsOf(stages[0]), replaces: true }, scope, scope);
    return new Agg(this.rt, this.table, { ...q.state, renamed: {} });
  }

  /** Values with how often they occur, most frequent first: `.countBy("city")`. */
  countBy<const B extends GroupKey<D>>(by: B): Agg<R, T, Grouped<D, B, { count: Accumulator<number> }>> {
    const grouped = this.group(by, (g) => ({ count: g.count() }));
    return grouped.next({ kind: "sort", by: { count: -1 } });
  }

  /**
   * Several results from the same documents in one query:
   * `.facet({ byCity: (q) => q.countBy("city"), newest: (q) => q.sort("-createdAt").limit(5) })`.
   * Returns one document, at most 16 MB. Put `.match()` before it, since indexes only help there.
   */
  facet<F extends Record<string, (q: Agg<R, T, D>) => AnyAgg>>(facets: F): Agg<R, T, { [K in keyof F]: ReturnType<F[K]>["_doc"][] }> {
    const stages: Record<string, Stage[]> = {};
    const shape: Shape = {};
    const start = new Agg<R, T, D>(this.rt, this.table, { ...this.state, stages: [] });
    for (const [name, build] of Object.entries(facets)) {
      const sub = build(start);
      if (!(sub instanceof Agg)) throw new QueryError(`facet "${name}" must return the query`);
      stages[name] = sub.state.stages;
      shape[name] = t.array(sub.state.scope.open ? t.any() : t.object(sub.state.scope.shape));
    }
    if (!Object.keys(stages).length) throw new QueryError("facet needs at least one part");
    const scope = { shape, open: false };
    const q = this.next({ kind: "facet", facets: stages }, scope, scope);
    return new Agg(this.rt, this.table, { ...q.state, renamed: {} });
  }

  /** Append the documents of another table: `.pick("total").union("oldOrders", (o) => o.pick("total"))`. */
  union<To extends keyof R & string, Q extends AnyAgg = Agg<R, To, DocOf<R, To>>>(
    target: To,
    build?: (q: Agg<R, To, DocOf<R, To>>) => Q,
  ): Agg<R, T, D | Q["_doc"]> {
    this.tableShape(target);
    const start = Agg.start(this.rt, target);
    const sub: AnyAgg = build ? build(start) : start;
    if (!(sub instanceof Agg)) throw new QueryError(`The callback of union("${target}") must return the query`);
    const mine = this.state.scope;
    const other = sub.state.scope;
    const shape = { ...mine.shape, ...other.shape };
    for (const key of Object.keys(shape)) {
      const [a, b] = [mine.shape[key], other.shape[key]];
      if (a && b && a !== b && (a.def.kind !== b.def.kind || a.def.shape || a.def.inner || a.def.values)) shape[key] = t.any();
    }
    const scope = { shape, open: mine.open || other.open };
    return this.next({ kind: "union", from: collectionName(this.rt.tables, target), sub: sub.state.stages }, scope, scope);
  }

  /** `n` random documents. */
  sample(n: number): Agg<R, T, D> {
    return this.next({ kind: "sample", n: wholeNumber("sample", n, 1) });
  }

  /** Continue with an embedded object as the document. Documents without it are dropped. */
  replaceRoot<P extends PathsTo<D, object>>(path: P): Agg<R, T, NonNullable<PathValue<D, P>>> {
    const field = this.scalar(path, "replaceRoot");
    const scope = { shape: field.def.shape ?? {}, open: !field.def.shape };
    if (!field.def.shape && field.def.kind !== "any") throw new QueryError(`"${path}" is not an object`);
    const stages = [{ $match: { [path]: { $type: "object" } } }, { $replaceRoot: { newRoot: `$${path}` } }];
    const q = this.next({ kind: "ops", stages, reads: [path], replaces: true }, scope, scope);
    return new Agg(this.rt, this.table, { ...q.state, renamed: {} });
  }

  /**
   * Calculate over neighbouring rows without grouping them: ranks, running totals, moving averages.
   * `.window({ by: "userId", sort: "createdAt" }, (w) => ({ soFar: w.sum("total", "running") }))`
   */
  window<A extends Record<string, WindowValue<any>>>(
    options: { /** Restart for each value of these fields. */ by?: Paths<D> | Paths<D>[]; sort?: SortKey<D> | SortKey<D>[] },
    build: (w: WindowTools<D>) => A,
  ): Agg<R, T, Simplify<Omit<D, keyof A> & { [K in keyof A]: A[K] extends WindowValue<infer V> ? V : never }>> {
    const sort = options.sort === undefined ? [] : ([options.sort].flat() as string[]);
    const tools = new WindowTools<D>((p, where) => this.scalar(p, where), this.exprTools(), sort.length > 0);
    const shape = { ...this.state.scope.shape };
    const output: Document = {};
    for (const [name, value] of Object.entries(build(tools))) {
      shape[this.newField(name)] = value.field;
      output[name] = value.expr;
    }
    if (!Object.keys(output).length) throw new QueryError("window needs at least one calculation");
    const spec = {
      ...this.partition(options.by as string | string[] | undefined),
      ...(sort.length ? { sortBy: this.sortKeys(sort) } : {}),
      output,
    };
    const scope = { ...this.state.scope, shape };
    return this.next({ kind: "ops", stages: [{ $setWindowFields: spec }], reads: readsOf(spec), keepsCount: true }, scope, scope);
  }

  private partition(by: string | string[] | undefined): Document {
    const paths = by === undefined ? [] : [by].flat();
    for (const p of paths) this.scalar(p, "by");
    if (!paths.length) return {};
    return { partitionBy: paths.length === 1 ? `$${paths[0]}` : Object.fromEntries(paths.map((p, i) => [`k${i}`, `$${p}`])) };
  }

  /**
   * Add documents for missing steps, e.g. days without sales: `.densify("day", { step: 1, unit: "day" })`.
   * Added documents only have this field (and `by`); use `.fill()` for the rest. Needs MongoDB 5.1+.
   */
  densify<P extends PathsTo<D, number | Date>>(
    path: P,
    options: { step: number; unit?: Unit; /** Default: from the smallest to the largest value found. */ range?: readonly [Loose<NonNullable<PathValue<D, P>>>, Loose<NonNullable<PathValue<D, P>>>]; by?: Paths<D> | Paths<D>[] },
  ): Agg<R, T, Simplify<{ [K in keyof D]?: D[K] }>> {
    const field = this.scalar(path, "densify");
    if (field.def.kind === "date" && !options.unit) throw new QueryError("densify on a date needs a unit");
    const by = options.by === undefined ? [] : ([options.by].flat() as string[]);
    for (const p of by) this.scalar(p, "by");
    const bounds = options.range ? (options.range as readonly unknown[]).map((v) => field.cast(v, path)) : "full";
    const range = { step: options.step, ...(options.unit ? { unit: options.unit } : {}), bounds };
    return this.next(
      { kind: "ops", stages: [{ $densify: { field: path, ...(by.length ? { partitionByFields: by } : {}), range } }], reads: [path, ...by] },
    );
  }

  /**
   * Fill empty fields: with a fixed `{ value }`, the `"last"` known value, or `"linear"` in between.
   * `.fill({ sort: "day", fields: { sales: { value: 0 }, price: "last" } })`. Needs MongoDB 5.3+.
   */
  fill<P extends Paths<D>>(options: {
    sort?: SortKey<D>;
    by?: Paths<D> | Paths<D>[];
    fields: { [K in P]?: "last" | "linear" | { value: Loose<NonNullable<PathValue<D, K>>> } };
  }): Agg<R, T, D> {
    const output: Document = {};
    for (const [path, how] of Object.entries(options.fields) as [string, "last" | "linear" | { value: unknown }][]) {
      const field = this.scalar(path, "fill");
      if (typeof how === "string" && !options.sort) throw new QueryError(`fill with "${how}" needs { sort }`);
      output[path] = typeof how === "string"
        ? { method: how === "last" ? "locf" : "linear" }
        : { value: { $literal: field.cast(how.value, path) } };
    }
    if (!Object.keys(output).length) throw new QueryError("fill needs at least one field");
    const spec = {
      ...this.partition(options.by as string | string[] | undefined),
      ...(options.sort ? { sortBy: this.sortKeys([options.sort]) } : {}),
      output,
    };
    return this.next({ kind: "ops", stages: [{ $fill: spec }], keepsCount: true });
  }

  /**
   * Words in the `.text()` fields of this table; adds `score`: `.search("red shoes").sort("-score")`.
   * Must come first; only `.match()` may precede it.
   */
  search(words: string): Agg<R, T, Simplify<Omit<D, "score"> & { score: number }>> {
    if (typeof words !== "string") throw new QueryError("search needs a string");
    this.newField("score");
    const filter = mergeFilters({ $text: { $search: words } }, this.leadingFilter("search"));
    const scope = { ...this.state.scope, shape: { ...this.state.scope.shape, score: t.number() } };
    const start = new Agg<R, T, D>(this.rt, this.table, { ...this.state, stages: [] });
    return start.next<D>({ kind: "match", filter }).next({ kind: "set", fields: { score: { $meta: "textScore" } } }, scope, scope);
  }

  /**
   * Nearest first, with `distance` in metres: `.near("location", [72.87, 19.07], { maxMeters: 5000 })`.
   * Must come first; only `.match()` may precede it.
   */
  near(
    path: PathsTo<D, Point>,
    at: [longitude: number, latitude: number],
    options: { maxMeters?: number; minMeters?: number } = {},
  ): Agg<R, T, Simplify<Omit<D, "distance"> & { distance: number }>> {
    const field = this.scalar(path, "near");
    if (field.def.kind !== "point") throw new QueryError(`"${path}" is not a t.point()`);
    this.newField("distance");
    const query = this.leadingFilter("near");
    const scope = { ...this.state.scope, shape: { ...this.state.scope.shape, distance: t.number() } };
    const stage = {
      $geoNear: {
        near: field.cast(at, path), key: path, distanceField: "distance", spherical: true, query,
        ...(options.maxMeters !== undefined ? { maxDistance: options.maxMeters } : {}),
        ...(options.minMeters !== undefined ? { minDistance: options.minMeters } : {}),
      },
    };
    const start = new Agg<R, T, D>(this.rt, this.table, { ...this.state, stages: [] });
    return start.next({ kind: "ops", stages: [stage], reads: [] }, scope, scope);
  }

  /** Filters so far, for steps MongoDB only allows at the start. */
  private leadingFilter(step: string): Document {
    return this.state.stages.reduce<Document>((all, s) => {
      if (s.kind !== "match") throw new QueryError(`.${step}() must come first; only .match() may precede it`);
      return mergeFilters(all, s.filter);
    }, {});
  }

  /**
   * Add computed fields: `.set((e) => ({ profit: e.subtract("price", "cost") }))`.
   * Mongo expressions work too, with the result type given by you:
   * `.set<{ profit: number }>({ profit: { $subtract: ["$price", "$cost"] } })`.
   */
  set<A extends Record<string, Expression<any>>>(build: (e: ExprTools<D>) => A): Agg<
    R, T, Simplify<Omit<D, keyof A> & { [K in keyof A]: A[K] extends Expression<infer V> ? V : never }>
  >;
  set<New extends object = Record<string, any>>(fields: { [K in keyof New]: unknown }): Agg<R, T, Simplify<Omit<D, keyof New> & New>>;
  set(input: object | ((e: ExprTools<D>) => Record<string, Expression<any>>)): any {
    const shape = { ...this.state.scope.shape };
    const fields: Document = {};
    for (const [key, value] of Object.entries(typeof input === "function" ? input(this.exprTools()) : input)) {
      const computed = value instanceof Expression;
      shape[key] = computed ? value.field : t.any();
      fields[key] = computed ? value.expr : value;
    }
    if (!Object.keys(fields).length) throw new QueryError("set needs at least one field");
    const scope = { ...this.state.scope, shape };
    return this.next({ kind: "set", fields }, scope, scope);
  }

  /** Any Mongo stages, for what has no short form. Fields are not checked after this. */
  raw<D2 = any>(...stages: Document[]): Agg<R, T, D2> {
    const scope = { ...this.state.scope, open: true };
    return stages.reduce<Agg<R, T, any>>((q, stage) => q.next({ kind: "raw", stage }, scope, scope), this);
  }

  /** Keep the result in memory. Writes made through this library invalidate it; other writers do not. */
  cache(seconds: number): Agg<R, T, D> {
    if (!(seconds > 0)) throw new QueryError("cache needs a number of seconds above 0");
    return new Agg(this.rt, this.table, { ...this.state, cacheSeconds: seconds });
  }

  /**
   * Run the query and store its result in another table, inside MongoDB (rows are not checked by the schema).
   * `replaceAll` deletes everything the table held before. `upsert` updates rows with the same `on` fields
   * (default `_id`, otherwise they need a unique index) and adds the others.
   */
  async saveTo<To extends keyof R & string>(
    target: To,
    options: { mode: "replaceAll" } | { mode: "upsert"; on?: Paths<DocOf<R, To>>[] },
  ): Promise<void> {
    if (!Object.hasOwn(this.rt.tables, target)) {
      throw new QueryError(`Unknown table "${target}". ${suggest(target, Object.keys(this.rt.tables))}`);
    }
    const into = collectionName(this.rt.tables, target);
    const on = options.mode === "upsert" ? options.on : undefined;
    if (options.mode !== "replaceAll" && options.mode !== "upsert") throw new QueryError('mode must be "replaceAll" or "upsert"');
    const last: Document = options.mode === "replaceAll"
      ? { $out: into }
      : { $merge: { into, ...(on?.length ? { on } : {}), whenMatched: "merge", whenNotMatched: "insert" } };
    try {
      await this.collection().aggregate([...this.toPipeline(), last]).toArray();
    } finally {
      this.rt.cache.invalidate(into);
    }
  }

  /** The optimized pipeline that will be sent to MongoDB. Works without a connection. */
  toPipeline(): Document[] {
    return compile(optimize(this.state.stages));
  }

  async run(options?: AggregateOptions): Promise<D[]> {
    return (await this.execute(this.state.stages, this.toPipeline(), options)) as D[];
  }

  /** First document or null. */
  async first(options?: AggregateOptions): Promise<D | null> {
    return (await this.limit(1).run(options))[0] ?? null;
  }

  async count(options?: AggregateOptions): Promise<number> {
    const stages = forCount(this.state.stages);
    const rows = await this.execute(stages, [...compile(stages), { $count: "n" }], options);
    return rows[0]?.n ?? 0;
  }

  /** One page plus totals. The page and the count run in parallel, and the count skips joins it does not need. */
  async paginate({ page, limit }: { page: number; limit: number }, options?: AggregateOptions): Promise<Page<D>> {
    wholeNumber("page", page, 1);
    wholeNumber("limit", limit, 1);
    const query = this.skipLimit({ skip: (page - 1) * limit, limit });
    // Operations of one session must not run in parallel.
    const [data, total] = options?.session
      ? [await query.run(options), await this.count(options)]
      : await Promise.all([query.run(options), this.count(options)]);
    const pages = Math.ceil(total / limit);
    return { data, total, page, limit, pages, hasNext: page < pages };
  }

  /** Read results one by one without loading all of them: `for await (const doc of q.stream())`. */
  stream(options?: AggregateOptions): AggregationCursor<D & Document> {
    return this.collection().aggregate<D & Document>(this.toPipeline(), options);
  }

  /** Runs the query and reports which indexes were used and what is slow about it. */
  async explain(): Promise<ExplainSummary> {
    const plan = await this.collection().aggregate(this.toPipeline()).explain("executionStats");
    return summarize(plan);
  }

  private collection() {
    return this.rt.mongo().collection(collectionName(this.rt.tables, this.table));
  }

  private async execute(stages: Stage[], pipeline: Document[], options?: AggregateOptions): Promise<Document[]> {
    const load = async () => {
      const started = performance.now();
      const docs = await this.collection().aggregate(pipeline, options).toArray();
      const ms = Math.round(performance.now() - started);
      if (this.rt.slowMs !== undefined && ms >= this.rt.slowMs) this.rt.onSlow({ table: this.table, ms, pipeline });
      return docs;
    };
    // Inside a session a query may see uncommitted data, which must not be shared.
    if (!this.state.cacheSeconds || options?.session) return load();
    const collections = [collectionName(this.rt.tables, this.table), ...collectionsIn(stages)];
    return this.rt.cache.wrap(collections, pipeline, this.state.cacheSeconds, load);
  }
}

/** Splits `["name", "orders.total"]` into `{ name: [], orders: ["total"] }`. */
function byRoot(paths: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const p of paths) {
    const root = rootOf(p);
    const rest = p.slice(root.length + 1);
    map.set(root, [...(map.get(root) ?? []), ...(rest ? [rest] : [])]);
  }
  return map;
}

function pickShape(shape: Shape, paths: string[]): Shape {
  const out: Shape = {};
  for (const [root, rest] of byRoot(paths)) {
    const field = shape[root];
    if (field) out[root] = rest.length ? mapShape(field, (s) => pickShape(s, rest)) : field;
  }
  return out;
}

function omitShape(shape: Shape, paths: string[]): Shape {
  const out = { ...shape };
  for (const [root, rest] of byRoot(paths)) {
    if (!rest.length) delete out[root];
    else if (out[root]) out[root] = mapShape(out[root], (s) => omitShape(s, rest));
  }
  return out;
}

function replaceAt(shape: Shape, [head, ...rest]: string[], field: AnyField): Shape {
  const current = shape[head!]!;
  return { ...shape, [head!]: rest.length ? mapShape(current, (s) => replaceAt(s, rest, field)) : field };
}
