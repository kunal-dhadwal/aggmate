import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { type ExplainSummary, summarize } from "../../../src/explain.js";
import type { Session } from "./app.js";
import { type QueryEditor, createEditor } from "./editor.js";
import type { Outcome } from "./engine.js";
import { features } from "./examples.js";
import { type Advice, advise, changes, usedFeatures } from "./insights.js";
import { Result, docsOf, pretty } from "./result.js";

interface Done {
  outcome: Outcome;
  changes: string[];
  advice: Advice[];
  used: Set<string>;
  explain?: ExplainSummary;
}

const OTHER_NAMES: Record<string, string> = {
  where: "match", filter: "match", find: "match", select: "pick", project: "pick", populate: "join", lookup: "join",
  orderBy: "sort", groupBy: "group", take: "limit", addFields: "set",
};

/** Turns "….where is not a function" into something that helps. */
function explainError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const name = /(\w+) is not a function$/.exec(message)?.[1];
  if (!name) return message;
  const other = OTHER_NAMES[name];
  return `There is no .${name}() here. ${other ? `Use .${other}() instead.` : "Press Ctrl+Space after the dot to see what is possible."}`;
}

const time = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`);

export function Playground({ session, incoming }: { session: Session; incoming?: { code: string } }) {
  const { info, engine, backend } = session;
  const list = useMemo(() => features(info.schema), [info]);
  const holder = useRef<HTMLDivElement>(null);
  const editor = useRef<QueryEditor>();
  const run = useRef<() => void>(() => {});
  const turn = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<Done>();
  const [tab, setTab] = useState<"result" | "pipeline">("result");
  const [comparison, setComparison] = useState<{ written: number; sent: number } | "running">();
  const storage = `aggmate-studio:${info.mode}:${info.database}`;

  run.current = async () => {
    const code = editor.current?.get() ?? "";
    const mine = ++turn.current;
    setBusy(true);
    setComparison(undefined);
    try {
      const outcome = await engine.execute(await editor.current!.toJs());
      if (mine !== turn.current) return;
      const { query } = outcome;
      const next: Done = {
        outcome, used: usedFeatures(outcome, code), advice: advise(info, outcome),
        changes: query ? changes(query.stages, query.optimized) : [],
      };
      setDone(next);
      setError(undefined);
      // The plan runs the query again, so it is asked for after the result is on screen.
      if (query && backend.explain && !outcome.fromCache) {
        const explain = await backend.explain(query.collection, query.sent).then(summarize, () => undefined);
        if (mine === turn.current && explain) setDone({ ...next, explain, advice: advise(info, outcome, explain) });
      }
    } catch (e) {
      if (mine === turn.current) setError(explainError(e));
    } finally {
      if (mine === turn.current) setBusy(false);
    }
  };

  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(storage);
    } catch { /* storage may be blocked */ }
    const first = incoming?.code ?? list.find((f) => f.code)!.code!;
    editor.current = createEditor(holder.current!, info.schema, incoming ? first : saved ?? first, {
      run: () => run.current(),
      change: (code) => {
        try {
          localStorage.setItem(storage, code);
        } catch { /* see above */ }
      },
    });
    if (incoming || saved === null) run.current();
    return () => editor.current?.dispose();
  }, []);

  const load = (code: string) => {
    editor.current?.set(code);
    setTab("result");
    run.current();
  };
  const lastIncoming = useRef(incoming);
  useEffect(() => {
    if (incoming && incoming !== lastIncoming.current) load(incoming.code);
    lastIncoming.current = incoming;
  }, [incoming]);

  const query = done?.outcome.query;
  const compare = async () => {
    setComparison("running");
    try {
      setComparison(await engine.compare(query!));
    } catch (e) {
      setComparison(undefined);
      setError((e as Error).message);
    }
  };
  const ms = done?.outcome.trips.reduce((sum, t) => sum + t.ms, 0) ?? 0;
  const docs = docsOf(done?.outcome.value);
  const possible = list.filter((f) => f.code).length;

  return (
    <main class="playground">
      <h1 class="hidden">Playground</h1>
      <div class="work">
        <div class="bar">
          <button type="button" class="primary" disabled={busy} onClick={() => run.current()}>{busy ? "Running…" : "Run"}</button>
          <kbd>Ctrl Enter</kbd>
          <label class="pick">
            Example
            <select value="" onChange={(e) => { const f = list.find((x) => x.id === e.currentTarget.value); e.currentTarget.value = ""; if (f?.code) load(f.code); }}>
              <option value="" disabled>Choose…</option>
              {list.filter((f) => f.code).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </label>
        </div>
        <div class="editor" ref={holder} />

        <div class="output" aria-live="polite">
          {error && <p class="error" role="alert">{error}</p>}
          {done && (
            <>
              <div class="tabs" role="tablist">
                <button type="button" role="tab" aria-selected={tab === "result"} onClick={() => setTab("result")}>Result</button>
                <button type="button" role="tab" aria-selected={tab === "pipeline"} onClick={() => setTab("pipeline")} disabled={!query}>Pipeline</button>
                <span class="numbers">
                  {docs && <span><b>{docs.length}</b> {docs.length === 1 ? "document" : "documents"}</span>}
                  <span title={info.mode === "demo" ? "Measured in your browser, not in MongoDB" : "Time until MongoDB returned the result"}>
                    {done.outcome.fromCache ? <b>from cache</b> : <><b>{time(ms)}</b>{info.mode === "demo" && " in your browser"}</>}
                  </span>
                </span>
              </div>
              <div class={error ? "stale" : undefined}>
                {tab === "result" || !query ? (
                  <>
                    <Result value={done.outcome.value} />
                    {done.outcome.trips.some((t) => t.truncated) && <p class="muted">There are more documents; the studio stops after {done.outcome.trips[0]!.docs.length}.</p>}
                  </>
                ) : (
                  <div class="pair">
                    <section><h3>As you wrote it</h3><pre>{pretty(query.written)}</pre></section>
                    <section><h3>Sent, optimized by aggmate</h3><pre>{pretty(query.sent)}</pre></section>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <aside>
        <section class={error ? "stale" : undefined}>
          <h2>Optimized for you</h2>
          {!query ? <p class="muted">Run an aggregation to see what changes.</p> : (
            <>
              {done!.changes.length ? <ul class="ticks">{done!.changes.map((c) => <li key={c}>{c}</li>)}</ul> : <p class="muted">Nothing to change; the order was already good.</p>}
              {done!.changes.length > 0 && !done!.outcome.fromCache && (
                comparison && comparison !== "running" ? (
                  <><dl class="compare">
                    {(["written", "sent"] as const).map((k) => (
                      <div key={k}>
                        <dt>{k === "written" ? "As written" : "Optimized"}</dt>
                        <dd><i style={{ width: `${Math.max(2, (comparison[k] / Math.max(comparison.written, comparison.sent, 0.01)) * 100)}%` }} /><span>{time(comparison[k])}</span></dd>
                      </div>
                    ))}
                  </dl>
                  {comparison.written < comparison.sent * 1.3 && <p class="muted">About the same for this query and this amount of data.</p>}</>
                ) : <button type="button" class="small" disabled={comparison === "running"} onClick={compare}>{comparison === "running" ? "Measuring…" : "Measure the difference"}</button>
              )}
              {done!.explain && (
                <p class="muted">
                  {done!.explain.docsExamined.toLocaleString("en")} documents read
                  {done!.explain.indexes.length ? <>, using {done!.explain.indexes.map((i) => <code key={i}>{i} </code>)}</> : ", without an index"}
                </p>
              )}
            </>
          )}
        </section>
        <section class={error ? "stale" : undefined}>
          <h2>Recommendations</h2>
          {!done?.advice.length ? <p class="muted">{query ? "Nothing to improve here." : "Appear after a run."}</p> : (
            <ul class="advice">{done.advice.map((a) => <li key={a.title}><b>{a.title}</b><span>{a.why}</span>{a.code && <code>{a.code}</code>}</li>)}</ul>
          )}
        </section>
        <section>
          <h2>Features <span class="muted">{done ? `${[...done.used].filter((u) => list.some((f) => f.id === u)).length} of ${possible} used in this query` : ""}</span></h2>
          <ul class="features">
            {list.map((f) => (
              <li key={f.id} class={done?.used.has(f.id) ? "used" : f.code ? "" : "off"}>
                <button type="button" disabled={!f.code} title={f.code ? "Load an example" : undefined} onClick={() => load(f.code!)}>
                  <b>{f.name}</b><span>{f.code ? f.hint : `${f.hint}; ${f.needs}`}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      </aside>
    </main>
  );
}
