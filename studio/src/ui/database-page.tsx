import type { FieldJson, IndexInfo, TableJson } from "../shared/schema.js";
import type { Session } from "./app.js";
import { Diagram } from "./diagram.js";

interface Row { path: string; field: FieldJson; depth: number; list: boolean }

/** All fields of a table, nested ones below their parent. */
export function rows(shape: Record<string, FieldJson>, prefix = "", depth = 0): Row[] {
  return Object.entries(shape).flatMap(([name, field]) => {
    let inner = field;
    while (inner.kind === "array") inner = inner.inner!;
    const path = prefix + name;
    const nested = inner.kind === "object" ? rows(inner.shape!, `${path}.`, depth + 1) : [];
    return [{ path, field, depth, list: field.kind === "array" }, ...nested];
  });
}

export const typeName = (f: FieldJson): string =>
  f.kind === "array" ? `${typeName(f.inner!)}[]` : f.values ? "enum" : f.kind === "objectId" ? "ObjectId" : f.kind;

export const refOf = (f: FieldJson): string | undefined => f.ref ?? (f.inner ? refOf(f.inner) : undefined);

const indexId = (ix: IndexInfo) => JSON.stringify(Object.entries(ix.key));
const number = (n: number) => n.toLocaleString("en");

/** Why an index exists. */
function reason(ix: IndexInfo, table: TableJson, planned: IndexInfo[]): string {
  const keys = Object.keys(ix.key);
  if (keys.length === 1 && keys[0] === "_id") return "Primary key, always there";
  if (!planned.some((p) => indexId(p) === indexId(ix))) return "Only in the database, not in the schema";
  if (Object.values(ix.key).includes("text")) return "Text search, from .text()";
  if (Object.values(ix.key).includes("2dsphere")) return "Places, from t.point()";
  const row = keys.length === 1 ? rows(table.shape).find((r) => r.path === keys[0]) : undefined;
  const ref = row && refOf(row.field);
  if (ref) return `Fast joins with ${ref}, from t.ref()`;
  if (row?.field.unique) return "No duplicates, from .unique()";
  if (row?.field.index) return "From .index()";
  return "From the indexes option";
}

export function DatabasePage({ session, onTry }: { session: Session; onTry: (code: string) => void }) {
  const { info, planned, engine } = session;
  const names = Object.keys(info.schema);
  const missing = names.flatMap((n) => planned[n]!.filter((p) => !info.tables[n]!.indexes.some((i) => indexId(i) === indexId(p))));
  const relations = names.reduce((sum, n) => sum + rows(info.schema[n]!.shape).filter((r) => refOf(r.field)).length, 0);
  const go = (name: string) => document.getElementById(`table-${name}`)?.scrollIntoView({ behavior: "smooth" });

  return (
    <main class="database">
      <h1>{info.database}</h1>
      <dl class="facts">
        <div><dt>Collections</dt><dd>{names.length}</dd></div>
        <div><dt>Documents</dt><dd>{number(names.reduce((s, n) => s + info.tables[n]!.count, 0))}</dd></div>
        <div><dt>Connections</dt><dd>{relations}</dd></div>
        <div><dt>Indexes</dt><dd>{names.reduce((s, n) => s + info.tables[n]!.indexes.length, 0)}</dd></div>
      </dl>
      {missing.length > 0 && (
        <p class="warn">
          {missing.length} {missing.length === 1 ? "index is" : "indexes are"} in the schema but not in the database, which makes joins and filters slow.
          Run <code>await db.createIndexes()</code> once.
        </p>
      )}

      <h2>How the collections connect</h2>
      <Diagram schema={info.schema} onOpen={go} />

      <h2>Collections</h2>
      {names.map((name) => {
        const table = info.schema[name]!;
        const facts = info.tables[name]!;
        const all = [...facts.indexes, ...planned[name]!.filter((p) => !facts.indexes.some((i) => indexId(i) === indexId(p)))];
        const joins = engine.joins(name);
        return (
          <details key={name} id={`table-${name}`} class="table" open>
            <summary>
              <span class="name">{name}</span>
              {table.collection !== name && <span class="muted">collection {table.collection}</span>}
              <span class="muted">{number(facts.count)} documents</span>
              <button type="button" class="small" onClick={(e) => { e.preventDefault(); onTry(`db.${name}.agg()\n  .limit(20)`); }}>View data</button>
            </summary>
            <div class="scroll">
              <table>
                <thead><tr><th>Field</th><th>Type</th><th>Rules</th></tr></thead>
                <tbody>
                  {rows(table.shape).map(({ path, field, depth }) => {
                    const ref = refOf(field);
                    return (
                      <tr key={path}>
                        <td class="mono" style={{ paddingLeft: `${12 + depth * 18}px` }}>{depth ? path.split(".").pop() : path}</td>
                        <td class="mono type">{typeName(field)}</td>
                        <td>
                          {path === "_id" && <span class="tag key">primary key</span>}
                          {ref && <a class="tag link" href="#/database" onClick={(e) => { e.preventDefault(); go(ref); }}>→ {ref}</a>}
                          {field.unique && <span class="tag">unique</span>}
                          {field.text && <span class="tag">searchable</span>}
                          {field.values && <span class="values">{field.values.join(" | ")}</span>}
                          {field.hasDefault && path !== "_id" && <span class="muted">default {field.defaultText}</span>}
                          {field.optional && <span class="muted">optional</span>}
                          {field.nullable && <span class="muted">may be null</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div class="pair">
              <section>
                <h3>Indexes</h3>
                <ul class="plain">
                  {all.map((ix) => {
                    const exists = facts.indexes.includes(ix);
                    return (
                      <li key={ix.name}>
                        <code>{Object.entries(ix.key).map(([k, v]) => (v === -1 ? `${k} ↓` : v === 1 ? k : `${k} (${v})`)).join(", ")}</code>
                        {ix.unique && <span class="tag">unique</span>}
                        {!exists && <span class="tag bad">missing</span>}
                        <span class="muted">{reason(ix, table, planned[name]!)}</span>
                      </li>
                    );
                  })}
                </ul>
              </section>
              <section>
                <h3>Can be joined with</h3>
                {joins.length === 0 ? <p class="muted">Nothing; no t.ref() leads here or away.</p> : (
                  <ul class="plain">
                    {joins.map((j) => (
                      <li key={j.via + j.target}>
                        <button type="button" class="linkish" onClick={() => onTry(j.code)}><code>{j.call}</code></button>
                        <span class="muted">{j.many ? "a list" : "one document"}, by {j.many && j.local === "_id" ? `${j.target}.${j.foreign}` : j.local}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </details>
        );
      })}
    </main>
  );
}
