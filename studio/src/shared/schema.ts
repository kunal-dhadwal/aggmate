import { type AnyField, Field, type Shape } from "../../../src/field.js";
import type { Registry, TableOptions } from "../../../src/table.js";

/** A field as plain JSON, so that a server can describe its schema to the browser. */
export interface FieldJson {
  kind: AnyField["def"]["kind"];
  optional?: boolean;
  nullable?: boolean;
  hasDefault?: boolean;
  /** Default value for display; "generated" when it comes from a function. */
  defaultText?: string;
  unique?: boolean;
  index?: boolean;
  text?: boolean;
  ref?: string;
  values?: readonly string[];
  inner?: FieldJson;
  shape?: Record<string, FieldJson>;
}
export interface TableJson {
  collection: string;
  options: TableOptions;
  shape: Record<string, FieldJson>;
}
export type SchemaJson = Record<string, TableJson>;

export interface IndexInfo {
  name: string;
  key: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
}
export interface Info {
  mode: "live" | "demo";
  database: string;
  schema: SchemaJson;
  /** Facts from the database itself. */
  tables: Record<string, { count: number; indexes: IndexInfo[] }>;
}

const mapValues = <A, B>(o: Record<string, A>, fn: (a: A) => B): Record<string, B> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fn(v)]));

function fieldToJson(field: AnyField): FieldJson {
  const { defaultValue, inner, shape, ...rest } = field.def;
  return {
    ...rest,
    ...(rest.hasDefault ? { defaultText: typeof defaultValue === "function" ? "generated" : JSON.stringify(defaultValue) } : {}),
    ...(inner ? { inner: fieldToJson(inner) } : {}),
    ...(shape ? { shape: mapValues(shape, fieldToJson) } : {}),
  };
}

function fieldFromJson({ defaultText: _, inner, shape, ...rest }: FieldJson): AnyField {
  return new Field({
    ...rest,
    ...(inner ? { inner: fieldFromJson(inner) } : {}),
    ...(shape ? { shape: mapValues(shape, fieldFromJson) } : {}),
  });
}

export const schemaToJson = (tables: Registry): SchemaJson =>
  Object.fromEntries(
    Object.entries(tables).map(([name, def]) => [
      name,
      { collection: def.options.collection ?? name, options: def.options, shape: mapValues(def.shape as Shape, fieldToJson) },
    ]),
  );

export const schemaFromJson = (schema: SchemaJson): Registry =>
  mapValues(schema, (table) => ({ shape: mapValues(table.shape, fieldFromJson), options: table.options }));

/** Builds the `db` declaration that gives the editor its suggestions. */
export function schemaTypes(schema: SchemaJson): string {
  const object = (shape: Record<string, FieldJson>): string =>
    `{ ${Object.entries(shape).map(([k, f]) => `${JSON.stringify(k)}: ${code(f)}`).join(", ")} }`;
  const base = (f: FieldJson): string => {
    switch (f.kind) {
      case "string":
        return f.values ? `t.enum(${f.values.map((v) => JSON.stringify(v)).join(", ")})` : "t.string()";
      case "array":
        return `t.array(${code(f.inner!)})`;
      case "object":
        return `t.object(${object(f.shape!)})`;
      default:
        return `t.${f.kind}()`;
    }
  };
  const code = (f: FieldJson): string => {
    const core = f.ref ? `t.ref(${JSON.stringify(f.ref)}${f.kind === "objectId" ? "" : `, ${base(f)}`})` : base(f);
    return core + (f.nullable ? ".nullable()" : "") + (f.optional ? ".optional()" : "") + (f.hasDefault ? ".default(null as any)" : "");
  };
  const tables = Object.entries(schema).map(([name, def]) => `  ${JSON.stringify(name)}: table(${object(def.shape)}),`);
  return `import { defineDb, t, table } from "aggmate";
const shape = defineDb({
${tables.join("\n")}
});
declare global {
  /** Your database. Start with \`db.<table>.agg()\`. */
  const db: typeof shape;
}
`;
}
