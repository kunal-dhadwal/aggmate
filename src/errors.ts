export interface Issue {
  path: string;
  message: string;
}

/** Thrown when a document or a filter value does not fit the schema. */
export class ValidationError extends Error {
  override name = "ValidationError";
  constructor(readonly issues: Issue[]) {
    super(issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; "));
  }
}

/** Thrown when a query is built incorrectly (unknown field, ambiguous join, ...). */
export class QueryError extends Error {
  override name = "QueryError";
}

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** `Did you mean "email"?`, or the list of options when nothing is close. */
export function suggest(input: string, options: string[]): string {
  const best = options
    .map((o) => ({ o, d: distance(input.toLowerCase(), o.toLowerCase()) }))
    .sort((x, y) => x.d - y.d)[0];
  if (best && best.d <= Math.max(2, Math.floor(input.length / 3))) return `Did you mean "${best.o}"?`;
  return options.length ? `Available: ${options.join(", ")}` : "";
}
