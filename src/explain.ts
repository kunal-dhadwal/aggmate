import type { Document } from "mongodb";

export interface ExplainSummary {
  /** Names of the indexes that were used, joins included. */
  indexes: string[];
  docsExamined: number;
  /** Plain-language problems; empty when all is well. */
  warnings: string[];
  /** Untouched answer from MongoDB. */
  plan: Document;
}

/** The layout of explain differs between server versions, so look for known keys anywhere in it. */
export function summarize(plan: Document): ExplainSummary {
  const indexes = new Set<string>();
  const warnings = new Set<string>();
  let docsExamined = 0;

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node !== "object" || node === null) return;
    const n = node as Document;
    if (typeof n.indexName === "string") indexes.add(n.indexName);
    if (n.stage === "COLLSCAN") warnings.add("Full collection scan: add an index on the fields used in match/sort");
    if (n.stage === "SORT" || n.$sort) warnings.add("In-memory sort: an index on the sort fields would avoid it");
    if (n.executionStats) docsExamined += Number(n.executionStats.totalDocsExamined ?? 0);
    if (n.$lookup) {
      const { from, foreignField } = n.$lookup;
      docsExamined += Number(n.totalDocsExamined ?? 0);
      for (const name of n.indexesUsed ?? []) indexes.add(name);
      if (Number(n.collectionScans ?? 0) > 0) {
        warnings.add(`Join with "${from}" scans the whole collection: add an index on "${foreignField}" (db.createIndexes())`);
      }
    }
    if (n.stage === "EQ_LOOKUP") {
      if (n.indexName) indexes.add(n.indexName);
      if (n.strategy === "NestedLoopJoin") {
        warnings.add(`Join with "${n.foreignCollection}" scans the whole collection: add an index on "${n.foreignField}" (db.createIndexes())`);
      }
    }
    for (const [key, value] of Object.entries(n)) {
      // Rejected plans did not run, and commands only repeat the query.
      if (key !== "rejectedPlans" && key !== "command" && key !== "$lookup") visit(value);
    }
  };
  visit(plan);
  return { indexes: [...indexes], docsExamined, warnings: [...warnings], plan };
}
