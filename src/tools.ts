import { QueryError } from "./errors.js";
import { type ExprTools, Expression } from "./expr.js";
import { type AnyField, type Shape, t } from "./field.js";
import type { Accumulator, Filter, LastPart, PathValue, Paths, PathsTo, SortKey, WindowValue } from "./types.js";

export function sortSpec(keys: string[], check: (path: string) => void): Record<string, 1 | -1> {
  const by: Record<string, 1 | -1> = {};
  for (const key of keys) {
    const path = key.startsWith("-") ? key.slice(1) : key;
    check(path);
    by[path] = key.startsWith("-") ? -1 : 1;
  }
  return by;
}

type NumberInput<D> = PathsTo<D, number> | ((e: ExprTools<D>) => Expression<number> | Expression<number | null>);
type Scalar = (path: string, where: string) => AnyField;

const make = (expr: Record<string, unknown>, field: AnyField): any => ({ expr, field });
const list = (f: AnyField) => t.array(f);

/** Calculations available inside `.group()`, `.bucket()` and `.bucketAuto()`. */
export class GroupTools<D> {
  constructor(
    private readonly scalar: Scalar,
    private readonly e: ExprTools<D>,
  ) {}

  private simple(op: string, path: string, wrap: (f: AnyField) => AnyField = (f) => f): any {
    return make({ [`$${op}`]: `$${path}` }, wrap(this.scalar(path, op)));
  }
  private number(op: string, input: unknown, where: Filter<D> | undefined, otherwise: 0 | null): any {
    const value = typeof input === "function" ? input(this.e).expr : (this.scalar(input as string, op), `$${input}`);
    return make({ [`$${op}`]: where ? { $cond: [this.e.condition(where), value, otherwise] } : value }, t.number());
  }

  /** Number of documents; with a filter only those that match: `g.count({ status: "paid" })`. */
  count(where?: Filter<D>): Accumulator<number> {
    return make({ $sum: where ? { $cond: [this.e.condition(where), 1, 0] } : 1 }, t.number());
  }
  /** `g.sum("total")`, `g.sum("total", { status: "paid" })` or `g.sum((e) => e.multiply("price", "qty"))`. */
  sum(input: NumberInput<D>, where?: Filter<D>): Accumulator<number> {
    return this.number("sum", input, where, 0);
  }
  avg(input: NumberInput<D>, where?: Filter<D>): Accumulator<number | null> {
    return this.number("avg", input, where, null);
  }
  /** Standard deviation. */
  stdDev(input: NumberInput<D>): Accumulator<number | null> {
    return this.number("stdDevPop", input, undefined, null);
  }
  /** Approximate middle value. Needs MongoDB 7.0+. */
  median(path: PathsTo<D, number>): Accumulator<number | null> {
    this.scalar(path, "median");
    return make({ $median: { input: `$${path}`, method: "approximate" } }, t.number());
  }
  /** Approximate percentile, e.g. 0.95. Needs MongoDB 7.0+. Returns a list with one number. */
  percentile(path: PathsTo<D, number>, ...p: [number, ...number[]]): Accumulator<(number | null)[]> {
    this.scalar(path, "percentile");
    return make({ $percentile: { input: `$${path}`, p, method: "approximate" } }, list(t.number()));
  }
  min<P extends Paths<D>>(path: P): Accumulator<PathValue<D, P>> {
    return this.simple("min", path);
  }
  max<P extends Paths<D>>(path: P): Accumulator<PathValue<D, P>> {
    return this.simple("max", path);
  }
  /** Value from the first document; sort before grouping. */
  first<P extends Paths<D>>(path: P): Accumulator<PathValue<D, P>> {
    return this.simple("first", path);
  }
  /** Value from the last document; sort before grouping. */
  last<P extends Paths<D>>(path: P): Accumulator<PathValue<D, P>> {
    return this.simple("last", path);
  }
  /** All values as a list. */
  list<P extends Paths<D>>(path: P): Accumulator<NonNullable<PathValue<D, P>>[]> {
    return this.simple("push", path, list);
  }
  /** All distinct values as a list, in no particular order. */
  unique<P extends Paths<D>>(path: P): Accumulator<NonNullable<PathValue<D, P>>[]> {
    return this.simple("addToSet", path, list);
  }
  /** Best `n` documents of the group: `g.top(3, "-total", ["_id", "total"])`. Needs MongoDB 5.2+. */
  top<const P extends Paths<D>>(n: number, sort: SortKey<D>, fields: readonly P[]): Accumulator<{ [K in P as LastPart<K>]: PathValue<D, K> }[]> {
    if (!Number.isInteger(n) || n < 1) throw new QueryError(`top needs a whole number >= 1, got ${n}`);
    if (!fields.length) throw new QueryError("top needs at least one field");
    const shape: Shape = {};
    const output: Record<string, unknown> = {};
    for (const path of fields) {
      const name = path.split(".").pop()!;
      if (Object.hasOwn(shape, name)) throw new QueryError(`top would create the field "${name}" twice`);
      shape[name] = this.scalar(path, "top");
      output[name] = `$${path}`;
    }
    const sortBy = sortSpec([sort], (p) => void this.scalar(p, "top"));
    return make({ $topN: { n, sortBy, output } }, list(t.object(shape)));
  }
  /** Any Mongo accumulator: `g.raw<number>({ $sum: ... })`. */
  raw<V = any>(expr: Record<string, unknown>): Accumulator<V> {
    return make(expr, t.any());
  }
}

/**
 * Which rows of the partition count: all, everything up to the current row, or an offset range such as
 * `[-6, 0]` for the current row and the six before it.
 */
export type WindowRange = "all" | "running" | readonly [number, number];

/** Calculations available inside `.window()`. */
export class WindowTools<D> {
  constructor(
    private readonly scalar: Scalar,
    private readonly e: ExprTools<D>,
    private readonly sorted: boolean,
  ) {}

  private over(op: string, input: unknown, range: WindowRange, field: AnyField): any {
    if (range !== "all") this.needSort(range === "running" ? "A running calculation" : "A range");
    const value = typeof input === "function" ? input(this.e).expr : input;
    const documents = range === "all" ? ["unbounded", "unbounded"] : range === "running" ? ["unbounded", "current"] : range;
    return make({ [op]: value, window: { documents } }, field);
  }
  private path(input: unknown, where: string): unknown {
    return typeof input === "string" ? (this.scalar(input, where), `$${input}`) : input;
  }
  private needSort(what: string) {
    if (!this.sorted) throw new QueryError(`${what} needs { sort } in .window()`);
  }

  /** 1, 2, 2, 4: equal values share a rank and leave a gap. */
  rank(): WindowValue<number> {
    this.needSort("rank");
    return make({ $rank: {} }, t.number());
  }
  /** 1, 2, 2, 3: equal values share a rank without a gap. */
  denseRank(): WindowValue<number> {
    this.needSort("denseRank");
    return make({ $denseRank: {} }, t.number());
  }
  /** 1, 2, 3, 4 */
  rowNumber(): WindowValue<number> {
    this.needSort("rowNumber");
    return make({ $documentNumber: {} }, t.number());
  }
  /** Value from another row: `-1` is the previous one, `1` the next one. */
  shift<P extends Paths<D>>(path: P, by: number): WindowValue<PathValue<D, P> | null> {
    this.needSort("shift");
    return make({ $shift: { output: this.path(path, "shift"), by, default: null } }, this.scalar(path, "shift"));
  }
  count(range: WindowRange = "all"): WindowValue<number> {
    return this.over("$sum", 1, range, t.number());
  }
  /** `w.sum("total", "running")` is a running total. */
  sum(input: NumberInput<D>, range: WindowRange = "all"): WindowValue<number> {
    return this.over("$sum", this.path(input, "sum"), range, t.number());
  }
  /** `w.avg("total", [-6, 0])` is a moving average over 7 rows. */
  avg(input: NumberInput<D>, range: WindowRange = "all"): WindowValue<number | null> {
    return this.over("$avg", this.path(input, "avg"), range, t.number());
  }
  min<P extends Paths<D>>(path: P, range: WindowRange = "all"): WindowValue<PathValue<D, P>> {
    return this.over("$min", this.path(path, "min"), range, this.scalar(path, "min"));
  }
  max<P extends Paths<D>>(path: P, range: WindowRange = "all"): WindowValue<PathValue<D, P>> {
    return this.over("$max", this.path(path, "max"), range, this.scalar(path, "max"));
  }
  /** Any Mongo window operator. */
  raw<V = any>(expr: Record<string, unknown>): WindowValue<V> {
    return make(expr, t.any());
  }
}
