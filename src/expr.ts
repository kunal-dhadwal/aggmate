import type { Document } from "mongodb";
import { QueryError } from "./errors.js";
import { type AnyField, isPlainObject, t } from "./field.js";
import { type Scope, compileFilter, lookup } from "./filter.js";
import type { Element, Filter, PathValue, Paths, PathsTo } from "./types.js";

/** A computed value inside `.set()`, `.group()` or `.window()`. */
export class Expression<V> {
  /** Types only. */
  declare readonly _value: V;
  constructor(
    readonly expr: unknown,
    readonly field: AnyField,
  ) {}
}

export type Unit = "year" | "quarter" | "month" | "week" | "day" | "hour" | "minute" | "second";

/** A field name, another calculation, or a plain number/date/boolean. Text needs `e.value("...")`. */
export type Arg<D, V> = PathsTo<D, V> | Expression<V> | Expression<V | null> | (V extends string ? never : V);

/** `null` when any argument can be missing, since Mongo then returns null. */
type NullOf<D, A> = A extends string
  ? undefined extends PathValue<D, A> ? null : null extends PathValue<D, A> ? null : never
  : A extends Expression<infer V> ? Extract<V, null> : never;

type ValueOf<D, A> = A extends string ? PathValue<D, A> : A extends Expression<infer V> ? V : A;

const literal = (value: unknown) => ({ $literal: value });

/** Calculations. A string is always a field name; write fixed text as `e.value("text")`. */
export class ExprTools<D> {
  constructor(
    private readonly scope: Scope,
    private readonly prefix = "$",
  ) {}

  /** @internal */
  arg(a: unknown): { expr: unknown; field: AnyField } {
    if (a instanceof Expression) return a;
    if (typeof a === "string") {
      return { expr: this.prefix + a, field: lookup(this.scope, a, "calculation")?.field ?? t.any() };
    }
    if (a === undefined) throw new QueryError("A calculation got undefined");
    return { expr: literal(a), field: t.any() };
  }
  private all = (args: unknown[]) => args.map((a) => this.arg(a).expr);
  private num = (expr: unknown): any => new Expression(expr, t.number());
  private str = (expr: unknown): any => new Expression(expr, t.string());

  /** The value of a field. */
  field<P extends Paths<D>>(path: P): Expression<PathValue<D, P>> {
    const { expr, field } = this.arg(path);
    return new Expression(expr, field);
  }
  /** A fixed value; needed for text. */
  value<const V>(value: V): Expression<V> {
    return new Expression(literal(value), t.any());
  }
  /** Any Mongo expression: `e.raw<number>({ $strLenCP: "$name" })`. */
  raw<V = any>(expr: unknown): Expression<V> {
    return new Expression(expr, t.any());
  }

  add<A extends Arg<D, number>[]>(...args: A): Expression<number | NullOf<D, A[number]>> {
    return this.num({ $add: this.all(args) });
  }
  subtract<A extends Arg<D, number>, B extends Arg<D, number>>(a: A, b: B): Expression<number | NullOf<D, A | B>> {
    return this.num({ $subtract: this.all([a, b]) });
  }
  multiply<A extends Arg<D, number>[]>(...args: A): Expression<number | NullOf<D, A[number]>> {
    return this.num({ $multiply: this.all(args) });
  }
  /** `null` when dividing by zero, instead of failing the query. */
  divide(a: Arg<D, number>, b: Arg<D, number>): Expression<number | null> {
    const [x, y] = this.all([a, b]);
    return this.num({ $cond: [{ $eq: [y, 0] }, null, { $divide: [x, y] }] });
  }
  mod<A extends Arg<D, number>>(a: A, by: number): Expression<number | NullOf<D, A>> {
    return this.num({ $mod: this.all([a, by]) });
  }
  round<A extends Arg<D, number>>(a: A, places = 0): Expression<number | NullOf<D, A>> {
    return this.num({ $round: [this.arg(a).expr, places] });
  }
  abs<A extends Arg<D, number>>(a: A): Expression<number | NullOf<D, A>> {
    return this.num({ $abs: this.arg(a).expr });
  }
  /** Largest of several values in one document. */
  largest(...args: Arg<D, number>[]): Expression<number | null> {
    return this.num({ $max: this.all(args) });
  }
  /** Smallest of several values in one document. */
  smallest(...args: Arg<D, number>[]): Expression<number | null> {
    return this.num({ $min: this.all(args) });
  }

  /** Joins text; missing parts count as empty: `e.concat("first", e.value(" "), "last")`. */
  concat(...args: Arg<D, string>[]): Expression<string> {
    return this.str({ $concat: this.all(args).map((a) => ({ $ifNull: [a, ""] })) });
  }
  upper(a: Arg<D, string>): Expression<string> {
    return this.str({ $toUpper: this.arg(a).expr });
  }
  lower(a: Arg<D, string>): Expression<string> {
    return this.str({ $toLower: this.arg(a).expr });
  }
  trim<A extends Arg<D, string>>(a: A): Expression<string | NullOf<D, A>> {
    return this.str({ $trim: { input: this.arg(a).expr } });
  }
  /** Part of a text, counted from 0. */
  substring(a: Arg<D, string>, start: number, length: number): Expression<string> {
    return this.str({ $substrCP: [this.arg(a).expr, start, length] });
  }

  /** Start of the day, week, month...: a real date, unlike `dateText`. */
  startOf<A extends Arg<D, Date>>(a: A, unit: Unit, timezone?: string): Expression<Date | NullOf<D, A>> {
    const expr = { $dateTrunc: { date: this.arg(a).expr, unit, ...(timezone ? { timezone } : {}) } };
    return new Expression(expr, t.date());
  }
  /** Date as text, e.g. `e.dateText("createdAt", "%d-%m-%Y", "Asia/Kolkata")`. */
  dateText<A extends Arg<D, Date>>(a: A, format = "%Y-%m-%d", timezone?: string): Expression<string | NullOf<D, A>> {
    return this.str({ $dateToString: { date: this.arg(a).expr, format, ...(timezone ? { timezone } : {}) } });
  }
  dateAdd<A extends Arg<D, Date>>(a: A, amount: number, unit: Unit): Expression<Date | NullOf<D, A>> {
    return new Expression({ $dateAdd: { startDate: this.arg(a).expr, unit, amount } }, t.date());
  }
  /** Whole units between two dates. */
  dateDiff<A extends Arg<D, Date>, B extends Arg<D, Date>>(from: A, to: B, unit: Unit): Expression<number | NullOf<D, A | B>> {
    return this.num({ $dateDiff: { startDate: this.arg(from).expr, endDate: this.arg(to).expr, unit } });
  }

  /** `e.if({ total: { gte: 1000 } }, e.value("big"), e.value("small"))` */
  if<A extends Arg<D, any>, B extends Arg<D, any>>(filter: Filter<D>, then: A, otherwise: B): Expression<ValueOf<D, A> | ValueOf<D, B>> {
    return new Expression({ $cond: [this.condition(filter), ...this.all([then, otherwise])] }, t.any());
  }
  /** First case whose filter matches wins. */
  switch<A extends Arg<D, any>, B extends Arg<D, any>>(cases: [Filter<D>, A][], otherwise: B): Expression<ValueOf<D, A> | ValueOf<D, B>> {
    const branches = cases.map(([filter, then]) => ({ case: this.condition(filter), then: this.arg(then).expr }));
    return new Expression({ $switch: { branches, default: this.arg(otherwise).expr } }, t.any());
  }
  /** The value, or `fallback` when it is missing or null. */
  ifNull<A extends Arg<D, any>, B extends Arg<D, any>>(a: A, fallback: B): Expression<NonNullable<ValueOf<D, A>> | ValueOf<D, B>> {
    const value = this.arg(a);
    return new Expression({ $ifNull: [value.expr, this.arg(fallback).expr] }, value.field);
  }

  /** Length of a list; 0 when it is missing. */
  size(list: PathsTo<D, readonly unknown[]> | Expression<unknown[]>): Expression<number> {
    return this.num({ $size: this.list(list).input });
  }
  /** Adds up a list: `e.sumOf("items", (i) => i.multiply("price", "qty"))`. */
  sumOf<P extends PathsTo<D, readonly unknown[]>>(
    list: P,
    value: (item: ExprTools<Element<NonNullable<PathValue<D, P>>>>) => Expression<number> | Expression<number | null>,
  ): Expression<number> {
    const { input, item } = this.list(list);
    return this.num({ $sum: { $map: { input, as: "item", in: value(item).expr } } });
  }
  /** Elements of a list that match the filter. */
  filter<P extends PathsTo<D, readonly unknown[]>>(
    list: P,
    filter: Filter<Element<NonNullable<PathValue<D, P>>>>,
  ): Expression<NonNullable<PathValue<D, P>>> {
    const { input, item, field } = this.list(list);
    return new Expression({ $filter: { input, as: "item", cond: item.condition(filter) } }, field);
  }

  private list(source: unknown) {
    const { expr, field } = this.arg(source);
    if (field.def.kind !== "array" && field.def.kind !== "any") throw new QueryError(`${typeof source === "string" ? `"${source}"` : "The value"} is not a list`);
    const shape = field.def.inner?.def.shape;
    const item = new ExprTools<any>({ shape: shape ?? {}, open: !shape }, "$$item.");
    return { input: { $ifNull: [expr, []] }, item, field };
  }

  /** A filter as an expression, with the same meaning it has in `.match()`. @internal */
  condition(filter: object): unknown {
    return this.translate(compileFilter(filter, this.scope));
  }

  private translate(filter: Document): unknown {
    const parts = Object.entries(filter).map(([key, value]) => {
      if (key === "$and" || key === "$or") return { [key]: (value as Document[]).map((f) => this.translate(f)) };
      if (key === "$nor") return { $not: [{ $or: (value as Document[]).map((f) => this.translate(f)) }] };
      const found = lookup(this.scope, key, "condition");
      const isList = found?.viaArray || found?.field.def.kind === "array";
      const ops: Document = isPlainObject(value) && Object.keys(value)[0]?.startsWith("$")
        ? value
        : value instanceof RegExp ? { $regex: value } : { $eq: value };
      if (isList && Object.keys(ops).some((op) => op !== "$size")) {
        throw new QueryError(`"${key}" is inside a list, which conditions cannot test; use .unwind() or e.filter()`);
      }
      return this.operators(this.prefix + key, ops);
    });
    return parts.length === 1 ? parts[0] : { $and: parts };
  }

  private operators(ref: string, ops: Document): unknown {
    const value = { $ifNull: [ref, null] };
    const present = { $ne: [value, null] };
    const parts = Object.entries(ops).map(([op, v]) => {
      switch (op) {
        case "$eq":
        case "$ne":
          return { [op]: [value, literal(v)] };
        case "$gt":
        case "$gte":
        case "$lt":
        case "$lte":
          // As an expression null counts as smaller than everything; in a filter it never matches.
          return { $and: [present, { [op]: [ref, literal(v)] }] };
        case "$in":
          return { $in: [value, literal(v)] };
        case "$nin":
          return { $not: [{ $in: [value, literal(v)] }] };
        case "$exists":
          return { [v ? "$ne" : "$eq"]: [{ $type: ref }, "missing"] };
        case "$regex":
          return { $regexMatch: { input: ref, regex: v, ...(ops.$options ? { options: ops.$options } : {}) } };
        case "$options":
          return undefined;
        case "$size":
          return { $eq: [{ $size: { $ifNull: [ref, []] } }, v] };
        case "$not":
          return { $not: [this.operators(ref, v)] };
        default:
          throw new QueryError(`"${op.slice(1)}" cannot be used in a condition`);
      }
    }).filter((p) => p !== undefined);
    return parts.length === 1 ? parts[0] : { $and: parts };
  }
}

/** Fields an expression reads, or undefined when that cannot be known. */
export function readsOf(value: unknown): string[] | undefined {
  const reads = new Set<string>();
  let known = true;
  const visit = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.startsWith("$$ROOT") || v.startsWith("$$CURRENT")) known = false;
      else if (v.startsWith("$") && !v.startsWith("$$")) reads.add(v.slice(1));
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (isPlainObject(v)) {
      for (const [key, child] of Object.entries(v)) {
        if (key === "$literal") continue;
        if (key === "$getField") known = false;
        if (key === "sortBy") for (const path of Object.keys(child as object)) reads.add(path);
        visit(child);
      }
    }
  };
  visit(value);
  return known ? [...reads] : undefined;
}
