import type { ObjectId } from "mongodb";
import type { AnyField, Field } from "./field.js";
import type { Registry } from "./table.js";

export type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type IsAny<T> = 0 extends 1 & T ? true : false;

type Atom = string | number | boolean | bigint | symbol | null | undefined | Date | ObjectId | RegExp | Function;

// ---------- schema -> document ----------

type OptionalOut<S> = { [K in keyof S]: S[K] extends { _t: { optOut: true } } ? K : never }[keyof S];
type OptionalIn<S> = { [K in keyof S]: S[K] extends { _t: { optIn: true } } ? K : never }[keyof S];
type OutOf<F> = F extends { _t: { out: infer O } } ? O : never;
type InOf<F> = F extends { _t: { in: infer I } } ? I : never;

export type InferOut<S> = { [K in Exclude<keyof S, OptionalOut<S>>]: OutOf<S[K]> } & {
  [K in OptionalOut<S>]?: OutOf<S[K]>;
};
export type InferIn<S> = { [K in Exclude<keyof S, OptionalIn<S>>]: InOf<S[K]> } & {
  [K in OptionalIn<S>]?: InOf<S[K]>;
};

/** Document as read from table `T`. */
export type DocOf<R extends Registry, T extends keyof R> = Simplify<InferOut<R[T]["shape"]>>;
/** Document as accepted by insert for table `T`. */
export type InputOf<R extends Registry, T extends keyof R> = Simplify<InferIn<R[T]["shape"]>>;

// ---------- dotted paths ----------

type Depth = [never, 0, 1, 2, 3, 4, 5, 6];

/** All dotted paths of a document, looking through arrays. */
export type Paths<D, N extends number = 6> = [N] extends [never]
  ? never
  : IsAny<D> extends true
    ? string
    : D extends Atom
      ? never
      : D extends readonly (infer U)[]
        ? Paths<U, N>
        : { [K in keyof D & string]: K | `${K}.${Paths<D[K], Depth[N]>}` }[keyof D & string];

export type PathValue<D, P extends string> =
  IsAny<D> extends true
    ? any
    : D extends null | undefined
      ? undefined
      : D extends readonly (infer U)[]
        ? PathValue<U, P>
        : P extends keyof D
          ? D[P]
          : P extends `${infer K}.${infer Rest}`
            ? K extends keyof D
              ? PathValue<D[K], Rest>
              : never
            : never;

/** Paths whose value is a `V`. */
export type PathsTo<D, V> = {
  [P in Paths<D>]: IsAny<PathValue<D, P>> extends true
    ? P
    : [NonNullable<PathValue<D, P>>] extends [never]
      ? never
      : NonNullable<PathValue<D, P>> extends V
        ? P
        : never;
}[Paths<D>];

// ---------- pick / omit / unwind ----------

type Head<P> = P extends `${infer K}.${string}` ? K : P;
type Tail<P, K extends string> = P extends `${K}.${infer Rest}` ? Rest : never;

export type PickPaths<D, P extends string> =
  IsAny<D> extends true
    ? any
    : D extends null | undefined
      ? D
      : D extends readonly (infer U)[]
        ? PickPaths<U, P>[]
        : { [K in keyof D as K extends Head<P> ? K : never]: K extends P ? D[K] : PickPaths<D[K], Tail<P, K & string>> };

export type OmitPaths<D, P extends string> =
  IsAny<D> extends true
    ? any
    : D extends Atom
      ? D
      : D extends readonly (infer U)[]
        ? OmitPaths<U, P>[]
        : {
            [K in keyof D as K extends P ? never : K]: [Tail<P, K & string>] extends [never]
              ? D[K]
              : OmitPaths<D[K], Tail<P, K & string>>;
          };

export type Element<V> = V extends readonly (infer U)[] ? U : V;

export type Unwind<D, P extends string, Keep extends boolean> = D extends null | undefined
  ? D
  : P extends keyof D
    ? Simplify<Omit<D, P> & (Keep extends true ? { [K in P]?: Element<NonNullable<D[P]>> } : { [K in P]: Element<NonNullable<D[P]>> })>
    : P extends `${infer K}.${infer Rest}`
      ? { [X in keyof D]: X extends K ? Unwind<D[X], Rest, Keep> : D[X] }
      : D;

// ---------- filters ----------

/** Accepts the easy-to-type form as well: string for ObjectId, string/number for Date. */
export type Loose<V> =
  IsAny<V> extends true
    ? any
    : V extends ObjectId
      ? ObjectId | string
      : V extends Date
        ? Date | string | number
        : V extends Atom
          ? V
          : V extends readonly (infer U)[]
            ? Loose<U>[]
            : { [K in keyof V]: Loose<V[K]> };

export interface CommonOps<E> {
  /** Equal. Use `{ eq: input }` for untrusted input: it can never be read as an operator. */
  eq?: Loose<E> | null;
  /** Not equal. */
  ne?: Loose<E> | null;
  /** Greater than. */
  gt?: Loose<E>;
  /** Greater than or equal. */
  gte?: Loose<E>;
  /** Less than. */
  lt?: Loose<E>;
  /** Less than or equal. */
  lte?: Loose<E>;
  /** From..to, both included. */
  between?: readonly [Loose<E>, Loose<E>];
  /** One of these values. */
  in?: readonly (Loose<E> | null)[];
  /** None of these values. */
  nin?: readonly (Loose<E> | null)[];
  /** The field is present / missing. */
  exists?: boolean;
}

export interface StringOps {
  /** Contains this text, ignoring case. Cannot use an index efficiently. */
  like?: string;
  /** Starts with this text, case-sensitive. Can use an index. */
  startsWith?: string;
  regex?: RegExp;
}

export interface ArrayOps<E> {
  /** Exact array length. */
  size?: number;
  /** Contains all of these values. */
  all?: readonly Loose<E>[];
  /** One single element matches the whole filter. */
  elemMatch?: E extends Atom ? never : Filter<E>;
}

export type Ops<V, E = Element<V>> = CommonOps<E> &
  ([E] extends [string] ? StringOps : {}) &
  (V extends readonly unknown[] ? ArrayOps<E> : {}) & { not?: Ops<V, E> };

type Condition<V> =
  IsAny<V> extends true
    ? any
    : Loose<V> | Loose<Element<V>> | null | readonly Loose<Element<V>>[] | ([Element<V>] extends [string] ? RegExp : never) | Ops<V>;

export type Filter<D> = { [P in Paths<D>]?: Condition<NonNullable<PathValue<D, P>>> } & {
  /** At least one of these matches. */
  or?: Filter<D>[];
  /** All of these match. */
  and?: Filter<D>[];
  /** None of these matches. */
  nor?: Filter<D>[];
};

export type SortKey<D> = Paths<D> | `-${Paths<D>}`;

// ---------- updates ----------

export interface Update<D> {
  /** Replace the value of these fields. */
  set?: { [P in Exclude<Paths<D>, "_id">]?: Loose<PathValue<D, P>> };
  /** Add to (or with a negative number, subtract from) these numbers. */
  inc?: { [P in PathsTo<D, number>]?: number };
  /** Remove these optional fields. */
  unset?: Paths<D>[];
  /** Append one element, or several when given an array. */
  push?: { [P in PathsTo<D, readonly unknown[]>]?: Loose<Element<NonNullable<PathValue<D, P>>>> | Loose<NonNullable<PathValue<D, P>>> };
  /** Remove every element equal to this one, or to any of several when given an array. */
  pull?: { [P in PathsTo<D, readonly unknown[]>]?: Loose<Element<NonNullable<PathValue<D, P>>>> | Loose<NonNullable<PathValue<D, P>>> };
}

// ---------- relations ----------

type RefsOfField<F, P extends string, Many extends boolean> =
  F extends Field<any, any, any, any, infer M>
    ? M extends { ref: infer To }
      ? { path: P; to: To; many: Many }
      : M extends { inner: infer I }
        ? RefsOfField<I, P, true>
        : M extends { shape: infer S }
          ? { [K in keyof S & string]: RefsOfField<S[K], `${P}.${K}`, Many> }[keyof S & string]
          : never
    : never;
type RefsOfShape<S> = { [K in keyof S & string]: RefsOfField<S[K], K, false> }[keyof S & string];

type Forward<E> = E extends { path: infer P; to: infer To; many: infer M } ? { target: To; via: P; many: M } : never;
type Reverse<E, T, Other extends string> = E extends { path: infer P extends string; to: T }
  ? { target: Other; via: `${Other}.${P}`; many: true }
  : never;

export type RelationsOf<R extends Registry, T extends keyof R> =
  | Forward<RefsOfShape<R[T]["shape"]>>
  | { [O in keyof R & string]: Reverse<RefsOfShape<R[O]["shape"]>, T, O> }[keyof R & string];

export type JoinTarget<R extends Registry, T extends keyof R> = RelationsOf<R, T>["target"] & keyof R & string;
export type ViaOf<R extends Registry, T extends keyof R, To> = Extract<RelationsOf<R, T>, { target: To }>["via"] & string;
export type IsMany<R extends Registry, T extends keyof R, To, V> = Extract<
  RelationsOf<R, T>,
  { target: To; via: V }
>["many"];

export type Joined<Sub, Many, One extends boolean, Required extends boolean> = [One] extends [true]
  ? Required extends true ? Sub : Sub | null
  : Many extends true
    ? Sub[]
    : Required extends true
      ? Sub
      : Sub | null;

// ---------- group ----------

export type DateBucket = "year" | "month" | "week" | "day" | "hour";
export type GroupKey<D> = Paths<D> | `${PathsTo<D, Date>}:${DateBucket}`;

export type LastPart<P extends string> = P extends `${string}.${infer Rest}` ? LastPart<Rest> : P;
type KeyName<B extends string> = B extends `${infer P}:${DateBucket}` ? LastPart<P> : LastPart<B>;
type NullIfMissing<V> = undefined extends V ? NonNullable<V> | null : V;
type KeyValue<D, B extends string> = B extends `${infer P}:${DateBucket}`
  ? null extends NullIfMissing<PathValue<D, P>> ? string | null : string
  : NullIfMissing<PathValue<D, B>>;

export interface Accumulator<V> {
  /** Types only. */
  readonly _v: V;
  readonly expr: Record<string, unknown>;
  readonly field: AnyField;
}

export interface WindowValue<V> {
  /** Types only. */
  readonly _w: V;
  readonly expr: Record<string, unknown>;
  readonly field: AnyField;
}

export type Accumulated<A> = { [K in keyof A]: A[K] extends Accumulator<infer V> ? V : never };

export type Grouped<D, B extends string, A> = Simplify<
  { [K in B as KeyName<K>]: KeyValue<D, K> } & Accumulated<A>
>;
