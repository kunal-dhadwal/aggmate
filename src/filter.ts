import type { Document } from "mongodb";
import { QueryError, suggest } from "./errors.js";
import { type AnyField, type Resolved, type Shape, isPlainObject, listPaths, resolve } from "./field.js";

/** Fields known at some point of a query. `open` means raw stages ran, so unknown fields are allowed. */
export interface Scope {
  shape: Shape;
  open: boolean;
}

const LOGICAL = new Set(["or", "and", "nor"]);
const OPS = [
  "eq", "ne", "gt", "gte", "lt", "lte", "between", "in", "nin", "exists",
  "like", "startsWith", "regex", "size", "all", "elemMatch", "not",
];
const strip = (key: string) => (key.startsWith("$") ? key.slice(1) : key);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Looks a path up, or throws with a suggestion. Returns undefined only for open scopes. */
export function lookup(scope: Scope, path: string, where: string): Resolved | undefined {
  const found = resolve(scope.shape, path);
  if (!found && (!scope.open || path.startsWith("$"))) {
    throw new QueryError(`Unknown field "${path}" in ${where}. ${suggest(path, listPaths(scope.shape))}`);
  }
  return found;
}

/** Turns a short filter into a Mongo filter, converting values to the schema's types. */
export function compileFilter(filter: object, scope: Scope): Document {
  if (!isPlainObject(filter)) throw new QueryError("A filter must be a plain object");
  const out: Document = {};
  for (const [rawKey, value] of Object.entries(filter)) {
    if (value === undefined) {
      throw new QueryError(`Filter value for "${rawKey}" is undefined. Use .when() for optional filters`);
    }
    const key = strip(rawKey);
    if (LOGICAL.has(key)) {
      if (!Array.isArray(value) || !value.length) throw new QueryError(`"${key}" needs a non-empty array of filters`);
      out[`$${key}`] = value.map((f) => compileFilter(f, scope));
      continue;
    }
    out[rawKey] = compileCondition(value, lookup(scope, rawKey, "filter")?.field, rawKey);
  }
  return out;
}

function compileCondition(value: unknown, field: AnyField | undefined, path: string): unknown {
  if (value instanceof RegExp) return value;
  if (isPlainObject(value) && Object.keys(value).length) {
    const keys = Object.keys(value);
    const children = elementOf(field)?.def.shape;
    // On an embedded object, keys that are its own fields mean "equals this object".
    const isOps = keys.every((k) => OPS.includes(strip(k)) && !(children && Object.hasOwn(children, k)));
    if (isOps) return compileOps(value, field, path);
    const bad = keys.find((k) => k.startsWith("$"));
    if (bad) throw new QueryError(`Unknown operator "${bad}" on "${path}". ${suggest(strip(bad), OPS)}`);
    if (!children && field && field.def.kind !== "any") {
      throw new QueryError(`Unknown operator "${keys.find((k) => !OPS.includes(strip(k)))}" on "${path}". ${suggest(keys[0]!, OPS)}`);
    }
  }
  // Short form: a list on a non-list field means "one of".
  if (Array.isArray(value) && field && field.def.kind !== "array" && field.def.kind !== "any") {
    return { $in: value.map((v) => castValue(v, field, path)) };
  }
  return castValue(value, field, path);
}

function elementOf(field: AnyField | undefined): AnyField | undefined {
  while (field?.def.kind === "array") field = field.def.inner;
  return field;
}

function castValue(value: unknown, field: AnyField | undefined, path: string): unknown {
  if (value === undefined) throw new QueryError(`Filter value for "${path}" is undefined`);
  if (value === null || !field) return value;
  // Comparing an array field with a single value checks its elements.
  if (field.def.kind === "array" && !Array.isArray(value)) return castValue(value, field.def.inner, path);
  return field.cast(value, path);
}

function compileOps(ops: Record<string, unknown>, field: AnyField | undefined, path: string): Document {
  const out: Document = {};
  const put = (op: string, value: unknown) => {
    if (op in out) throw new QueryError(`Conflicting operators on "${path}"; combine them with "and"`);
    out[op] = value;
  };
  const list = (op: string, value: unknown): unknown[] => {
    if (!Array.isArray(value)) throw new QueryError(`"${op}" on "${path}" needs an array`);
    return value;
  };
  const text = (op: string, value: unknown): string => {
    if (typeof value !== "string") throw new QueryError(`"${op}" on "${path}" needs a string`);
    return escapeRegex(value);
  };

  for (const [key, value] of Object.entries(ops)) {
    const op = strip(key);
    if (value === undefined) throw new QueryError(`"${path}.${op}" is undefined. Use .when() for optional filters`);
    switch (op) {
      case "in":
      case "nin":
      case "all":
        put(`$${op}`, list(op, value).map((v) => castValue(v, field, path)));
        break;
      case "between": {
        const range = list(op, value);
        if (range.length !== 2) throw new QueryError(`"between" on "${path}" needs [from, to]`);
        put("$gte", castValue(range[0], field, path));
        put("$lte", castValue(range[1], field, path));
        break;
      }
      case "exists":
        if (typeof value !== "boolean") throw new QueryError(`"exists" on "${path}" needs true or false`);
        put("$exists", value);
        break;
      case "size":
        if (!Number.isInteger(value)) throw new QueryError(`"size" on "${path}" needs a whole number`);
        put("$size", value);
        break;
      case "like":
        put("$regex", text(op, value));
        put("$options", "i");
        break;
      case "startsWith":
        put("$regex", `^${text(op, value)}`);
        break;
      case "regex":
        if (!(value instanceof RegExp)) throw new QueryError(`"regex" on "${path}" needs a RegExp`);
        put("$regex", value);
        break;
      case "elemMatch": {
        const shape = elementOf(field)?.def.shape;
        put("$elemMatch", compileFilter(value as object, { shape: shape ?? {}, open: !shape }));
        break;
      }
      case "not": {
        if (!isPlainObject(value)) throw new QueryError(`"not" on "${path}" needs operators; for a value use "ne"`);
        put("$not", compileOps(value, field, path));
        break;
      }
      default:
        if (!OPS.includes(op)) throw new QueryError(`Unknown operator "${key}" on "${path}". ${suggest(op, OPS)}`);
        put(`$${op}`, castValue(value, field, path));
    }
  }
  return out;
}

/** Fields a compiled filter reads. */
export function filterPaths(filter: Document): string[] {
  return Object.entries(filter).flatMap(([key, value]) =>
    key === "$or" || key === "$and" || key === "$nor" ? (value as Document[]).flatMap(filterPaths) : [key],
  );
}

export const filterRoots = (filter: Document): Set<string> => new Set(filterPaths(filter).map((p) => p.split(".")[0]!));
