import { ObjectId } from "mongodb";
import { type AnyField, type Field, type Shape, checkNames, t } from "./field.js";
import type { Simplify } from "./types.js";

export interface IndexSpec {
  /** `"status"` ascending, `"-createdAt"` descending. */
  fields: string[];
  unique?: boolean;
  /** Mongo deletes the document this many seconds after the date in the field. */
  expireAfterSeconds?: number;
}

export interface TableOptions {
  /** Real collection name, when it differs from the table name. */
  collection?: string;
  /** Adds and maintains `createdAt` and `updatedAt`. */
  timestamps?: boolean;
  /** Extra (compound) indexes. */
  indexes?: IndexSpec[];
}

type DefaultDate = Field<Date, Date | string | number, false, true>;
type IdField = Field<ObjectId, ObjectId | string, false, true>;

export type FullShape<S, O> = Simplify<
  (S extends { _id: AnyField } ? {} : { _id: IdField }) &
    S &
    (O extends { timestamps: true } ? { createdAt: DefaultDate; updatedAt: DefaultDate } : {})
>;

export interface TableDef<S> {
  shape: S;
  options: TableOptions;
}

export type AnyTable = TableDef<any>;
export type Registry = Record<string, AnyTable>;

/** Describes one collection. */
export function table<S extends Shape, const O extends TableOptions = {}>(
  shape: S,
  options?: O,
): TableDef<FullShape<S, O>> {
  checkNames(shape);
  const now = () => new Date();
  const full: Shape = {
    ...("_id" in shape ? {} : { _id: t.objectId().default(() => new ObjectId()) }),
    ...shape,
    ...(options?.timestamps ? { createdAt: t.date().default(now), updatedAt: t.date().default(now) } : {}),
  };
  return { shape: full as FullShape<S, O>, options: options ?? {} };
}

export interface Relation {
  target: string;
  /** Name that tells apart several relations between the same two tables. */
  via: string;
  local: string;
  foreign: string;
  many: boolean;
}

export interface Ref {
  path: string;
  to: string;
  many: boolean;
}

export function refsOf(shape: Shape): Ref[] {
  const walk = (field: AnyField, path: string, many: boolean): Ref[] => {
    const d = field.def;
    if (d.ref) return [{ path, to: d.ref, many }];
    if (d.inner) return walk(d.inner, path, true);
    return Object.entries(d.shape ?? {}).flatMap(([k, f]) => walk(f, `${path}.${k}`, many));
  };
  return Object.entries(shape).flatMap(([k, f]) => walk(f, k, false));
}

/** Every join possible from `name`, found from `t.ref()` in both directions. */
export function relationsOf(tables: Registry, name: string): Relation[] {
  const forward = refsOf(tables[name]!.shape).map((r) => ({
    target: r.to,
    via: r.path,
    local: r.path,
    foreign: "_id",
    many: r.many,
  }));
  const reverse = Object.entries(tables).flatMap(([other, def]) =>
    refsOf(def.shape)
      .filter((r) => r.to === name)
      .map((r) => ({ target: other, via: `${other}.${r.path}`, local: "_id", foreign: r.path, many: true })),
  );
  return [...forward, ...reverse];
}

export const collectionName = (tables: Registry, name: string): string =>
  tables[name]!.options.collection ?? name;
