import { useMemo, useState } from "preact/hooks";

type Doc = Record<string, any>;
const MAX_ROWS = 200;

const isId = (v: unknown): v is { toHexString(): string } => typeof v === "object" && v !== null && "toHexString" in v;

/** JSON that keeps ObjectIds and dates recognisable. */
export function pretty(value: unknown, indent = ""): string {
  if (isId(value)) return `ObjectId("${value.toHexString()}")`;
  if (value instanceof Date) return `Date("${value.toISOString()}")`;
  if (value instanceof RegExp) return String(value);
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? String(value);
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  const parts = Array.isArray(value)
    ? value.map((v) => pretty(v, `${indent}  `))
    : Object.entries(value).map(([k, v]) => `${/^[\w$]+$/.test(k) ? k : JSON.stringify(k)}: ${pretty(v, `${indent}  `)}`);
  if (!parts.length) return open + close;
  const line = `${open} ${parts.join(", ")} ${close}`;
  if (line.length + indent.length <= 90 && !line.includes("\n")) return line;
  return `${open}\n${parts.map((p) => `${indent}  ${p}`).join(",\n")}\n${indent}${close}`;
}

function Cell({ value }: { value: unknown }) {
  if (value === undefined) return <span class="muted">–</span>;
  if (value === null) return <span class="muted">null</span>;
  if (isId(value)) return <span class="mono id" title={value.toHexString()}>…{value.toHexString().slice(-6)}</span>;
  if (value instanceof Date) return <time class="nowrap" dateTime={value.toISOString()}>{value.toISOString().replace("T", " ").slice(0, 16)}</time>;
  if (typeof value === "object") {
    const text = pretty(value).replace(/\s+/g, " ");
    return <span class="mono deep" title={text.slice(0, 1000)}>{text.length > 140 ? `${text.slice(0, 140)}…` : text}</span>;
  }
  return <>{typeof value === "number" ? value.toLocaleString("en", { maximumFractionDigits: 2 }) : String(value)}</>;
}

/** Documents of a result; the totals of a page are shown separately. */
export const docsOf = (value: any): Doc[] | undefined => {
  const list = Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : undefined;
  return list?.every((d: unknown) => typeof d === "object" && d !== null) ? list : undefined;
};

export function Result({ value }: { value: unknown }) {
  const docs = docsOf(value);
  const [view, setView] = useState<"table" | "json">("table");
  const columns = useMemo(() => [...new Set((docs ?? []).slice(0, MAX_ROWS).flatMap((d) => Object.keys(d)))], [docs]);
  if (docs?.length === 0) return <p class="empty">No documents match this query.</p>;
  const { data: _, ...page } = docs && !Array.isArray(value) ? (value as Doc) : {};
  return (
    <>
      {docs && (
        <div class="switch" role="group" aria-label="View">
          <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")}>Table</button>
          <button type="button" aria-pressed={view === "json"} onClick={() => setView("json")}>JSON</button>
        </div>
      )}
      {Object.keys(page).length > 0 && <p class="muted">{Object.entries(page).map(([k, v]) => `${k}: ${v}`).join(" · ")}</p>}
      {docs && view === "table" ? (
        <div class="scroll">
          <table>
            <thead><tr>{columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>
              {docs.slice(0, MAX_ROWS).map((d, i) => (
                <tr key={i}>{columns.map((c) => <td key={c} class={typeof d[c] === "number" ? "num" : undefined}><Cell value={d[c]} /></td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <pre>{pretty(docs ? docs.slice(0, MAX_ROWS) : value)}</pre>}
      {docs && docs.length > MAX_ROWS && <p class="muted">Showing the first {MAX_ROWS} of {docs.length}.</p>}
    </>
  );
}
