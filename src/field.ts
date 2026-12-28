import { ObjectId } from "mongodb";
import { type Issue, QueryError, ValidationError, suggest } from "./errors.js";
import type { InferIn, InferOut, Simplify } from "./types.js";

export type Kind = "string" | "number" | "boolean" | "date" | "objectId" | "point" | "array" | "object" | "any";

export interface Leaf { leaf: true }

interface Def {
  kind: Kind;
  optional?: boolean;
  nullable?: boolean;
  hasDefault?: boolean;
  defaultValue?: unknown;
  unique?: boolean;
  index?: boolean;
  text?: boolean;
  /** Table name this field points to. */
  ref?: string;
  /** Allowed values of an enum. */
  values?: readonly string[];
  /** Element of an array. */
  inner?: AnyField;
  /** Children of an object. */
  shape?: Shape;
}

export type AnyField = Field<any, any, any, any, any>;
export type Shape = Record<string, AnyField>;

export const isObjectId = (v: unknown): v is ObjectId =>
  typeof v === "object" && v !== null && (v as { _bsontype?: string })._bsontype === "ObjectId";

export const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const show = (v: unknown): string => {
  if (Array.isArray(v)) return "an array";
  if (isPlainObject(v)) return `an object with keys [${Object.keys(v).join(", ")}]`;
  return typeof v === "string" ? JSON.stringify(v) : String(v);
};

export class Field<Out, In = Out, OptOut extends boolean = false, OptIn extends boolean = false, M = Leaf> {
  /** Types only; never present at runtime. */
  declare readonly _t: { out: Out; in: In; optOut: OptOut; optIn: OptIn; meta: M };

  constructor(readonly def: Def) {}

  private with<F extends AnyField>(patch: Partial<Def>): F {
    return new Field({ ...this.def, ...patch }) as unknown as F;
  }

  /** The field may be missing from the document. */
  optional(): Field<Out, In, true, true, M> {
    return this.with({ optional: true });
  }

  /** The field may be `null`. */
  nullable(): Field<Out | null, In | null, OptOut, OptIn, M> {
    return this.with({ nullable: true });
  }

  /** Value used on insert when the field is missing. Pass a function for a fresh value each time. */
  default(value: In | (() => In)): Field<Out, In, false, true, M> {
    return this.with({ hasDefault: true, defaultValue: value, optional: false });
  }

  /** Adds a unique index (created by `db.createIndexes()`). */
  unique(): this {
    return this.with({ unique: true });
  }

  /** Adds an index (created by `db.createIndexes()`). */
  index(): this {
    return this.with({ index: true });
  }

  /** Makes the field searchable with `.search()` (index created by `db.createIndexes()`). */
  text(): this {
    return this.with({ text: true });
  }

  /** Converts a value to this field's type, or throws a ValidationError. */
  cast(value: unknown, path = ""): Out {
    return this.convert(value, path) as Out;
  }

  private convert(v: unknown, path: string): unknown {
    const d = this.def;
    const fail = (expected: string): never => {
      throw new ValidationError([{ path, message: `expected ${expected}, got ${show(v)}` }]);
    };
    if (v === null) return d.nullable || d.kind === "any" ? null : fail(d.kind);

    switch (d.kind) {
      case "any":
        return v;
      case "string":
        if (typeof v !== "string") return fail("string");
        if (d.values && !d.values.includes(v)) return fail(`one of ${d.values.join(" | ")}`);
        return v;
      case "number": {
        const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
        return typeof n === "number" && Number.isFinite(n) ? n : fail("number");
      }
      case "boolean":
        if (v === "true") return true;
        if (v === "false") return false;
        return typeof v === "boolean" ? v : fail("boolean");
      case "date": {
        if (!(v instanceof Date) && typeof v !== "string" && typeof v !== "number") return fail("date");
        const date = new Date(v);
        return Number.isNaN(date.getTime()) ? fail("a valid date") : date;
      }
      case "objectId":
        if (isObjectId(v)) return v;
        return typeof v === "string" && /^[0-9a-f]{24}$/i.test(v) ? new ObjectId(v) : fail("ObjectId");
      case "point": {
        const c = isPlainObject(v) && v.type === "Point" ? v.coordinates : v;
        const ok = Array.isArray(c) && c.length === 2 && c.every((n) => Number.isFinite(n)) &&
          Math.abs(c[0] as number) <= 180 && Math.abs(c[1] as number) <= 90;
        return ok ? { type: "Point", coordinates: [...(c as number[])] } : fail("[longitude, latitude]");
      }
      case "array": {
        if (!Array.isArray(v)) return fail("array");
        return collect((attempt) => v.map((item, i) => attempt(() => d.inner!.cast(item, `${path}.${i}`))));
      }
      case "object":
        return isPlainObject(v) ? castShape(d.shape!, v, path) : fail("object");
    }
  }
}

/** Runs several casts and reports every problem at once instead of only the first. */
function collect<T>(run: (attempt: <V>(fn: () => V) => V | undefined) => T): T {
  const issues: Issue[] = [];
  const result = run((fn) => {
    try {
      return fn();
    } catch (e) {
      if (!(e instanceof ValidationError)) throw e;
      issues.push(...e.issues);
      return undefined;
    }
  });
  if (issues.length) throw new ValidationError(issues);
  return result;
}

export function castShape(shape: Shape, input: Record<string, unknown>, path = ""): Record<string, unknown> {
  const at = (key: string) => (path ? `${path}.${key}` : key);
  return collect((attempt) => {
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(shape)) {
      let value = input[key];
      if (value === undefined && field.def.hasDefault) {
        const dv = field.def.defaultValue;
        value = typeof dv === "function" ? dv() : dv;
      }
      if (value === undefined) {
        if (!field.def.optional) {
          attempt(() => {
            throw new ValidationError([{ path: at(key), message: "is required" }]);
          });
        }
        continue;
      }
      out[key] = attempt(() => field.cast(value, at(key)));
    }
    for (const key of Object.keys(input)) {
      if (Object.hasOwn(shape, key)) continue;
      attempt(() => {
        throw new ValidationError([
          { path: at(key), message: `unknown field. ${suggest(key, Object.keys(shape))}` },
        ]);
      });
    }
    return out;
  });
}

type RefField<R extends string, Out, In> = Field<Out, In, false, false, { ref: R }>;

/**
 * Points to the `_id` of another table. Joins and indexes are derived from it.
 * `t.ref("users")` holds an ObjectId; `t.ref("users", t.string())` is for tables with string ids.
 */
// Overloads, because a single signature with a default type lets TypeScript infer `any` for the value.
function ref<const R extends string>(table: R): RefField<R, ObjectId, ObjectId | string>;
function ref<const R extends string, Out, In>(table: R, type: Field<Out, In>): RefField<R, Out, In>;
function ref(table: string, type: AnyField = t.objectId()): AnyField {
  return new Field({ ...type.def, ref: table });
}

/** A place as GeoJSON. */
export interface Point {
  type: "Point";
  coordinates: number[];
}

/** Field types used to describe a table. */
export const t = {
  string: () => new Field<string>({ kind: "string" }),
  number: () => new Field<number>({ kind: "number" }),
  boolean: () => new Field<boolean>({ kind: "boolean" }),
  date: () => new Field<Date, Date | string | number>({ kind: "date" }),
  objectId: () => new Field<ObjectId, ObjectId | string>({ kind: "objectId" }),
  /** Anything goes; no checks and no suggestions below this field. */
  any: () => new Field<any>({ kind: "any" }),
  enum: <const V extends string>(...values: V[]) => new Field<V>({ kind: "string", values }),
  array: <F extends AnyField>(inner: F) =>
    new Field<F["_t"]["out"][], F["_t"]["in"][], false, false, { inner: F }>({ kind: "array", inner }),
  object: <S extends Shape>(shape: S) => {
    checkNames(shape);
    return new Field<Simplify<InferOut<S>>, Simplify<InferIn<S>>, false, false, { shape: S }>({
      kind: "object",
      shape,
    });
  },
  /** A place, given as `[longitude, latitude]`. Gets a geo index and works with `.near()`. */
  point: () =>
    new Field<Point, Point | [number, number]>({
      kind: "point",
      shape: { type: t.string(), coordinates: t.array(t.number()) },
    }),
  ref,
};

const LOGICAL = ["or", "and", "nor"];

export function checkNames(shape: Shape): void {
  for (const name of Object.keys(shape)) {
    if (LOGICAL.includes(name)) throw new QueryError(`"${name}" is reserved for filters; choose another field name`);
    if (name === "" || name.startsWith("$") || name.includes(".")) {
      throw new QueryError(`Invalid field name "${name}": it cannot be empty, start with "$" or contain "."`);
    }
  }
}

/** A resolved path: the field, and whether an array was crossed on the way. */
export interface Resolved {
  field: AnyField;
  viaArray: boolean;
}

export function resolve(shape: Shape, path: string): Resolved | undefined {
  let viaArray = false;
  let field: AnyField | undefined;
  let current: Shape | undefined = shape;
  for (const part of path.split(".")) {
    if (field?.def.kind === "any") return { field, viaArray };
    if (field?.def.kind === "array") {
      if (/^\d+$/.test(part)) {
        field = field.def.inner!;
        current = field.def.shape;
        continue;
      }
      while (field?.def.kind === "array") {
        field = field.def.inner!;
        viaArray = true;
      }
      if (field?.def.kind === "any") return { field, viaArray };
      current = field?.def.shape;
    }
    field = current && Object.hasOwn(current, part) ? current[part] : undefined;
    if (!field) return undefined;
    current = field.def.shape;
  }
  return field && { field, viaArray };
}

export function listPaths(shape: Shape, prefix = ""): string[] {
  return Object.entries(shape).flatMap(([key, field]) => {
    let f: AnyField = field;
    while (f.def.kind === "array") f = f.def.inner!;
    const path = prefix + key;
    return f.def.shape ? [path, ...listPaths(f.def.shape, `${path}.`)] : [path];
  });
}

/** Rewrites the object shape inside a field, looking through arrays. */
export function mapShape(field: AnyField, fn: (shape: Shape) => Shape): AnyField {
  const d = field.def;
  if (d.kind === "array") return new Field({ ...d, inner: mapShape(d.inner!, fn) });
  if (d.shape) return new Field({ ...d, shape: fn(d.shape) });
  return field;
}
