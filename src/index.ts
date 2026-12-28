export { ObjectId } from "mongodb";
export { t, type Field, type Point } from "./field.js";
export { table, type IndexSpec, type Relation, type TableOptions } from "./table.js";
export { defineDb, type Db, type DbOptions } from "./db.js";
export type { Model, WriteOptions } from "./model.js";
export type { Agg, JoinOptions, Page, SlowQuery, TreeOptions } from "./agg.js";
export type { Expression, ExprTools, Unit } from "./expr.js";
export type { GroupTools, WindowRange, WindowTools } from "./tools.js";
export type { ExplainSummary } from "./explain.js";
export { QueryError, ValidationError, type Issue } from "./errors.js";
export type { DocOf, Filter, InputOf, Paths, Update } from "./types.js";

/** Document type of a query: `type Row = ResultOf<typeof query>`. */
export type ResultOf<Q extends { readonly _doc: unknown }> = Q["_doc"];
