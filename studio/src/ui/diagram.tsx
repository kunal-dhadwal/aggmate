import dagre from "@dagrejs/dagre";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { SchemaJson } from "../shared/schema.js";
import { refOf, rows, typeName } from "./database-page.js";

const WIDTH = 230;
const HEAD = 34;
const LINE = 22;
const MAX = 9;

interface Card { name: string; x: number; y: number; h: number; lines: { path: string; type: string; ref?: string; key: boolean }[]; more: number }
interface Edge { from: string; path: string; to: string; many: boolean }

/** Draws every collection as a card and every t.ref() as a line, laid out automatically. */
function layout(schema: SchemaJson) {
  const cards = new Map<string, Card>();
  const edges: Edge[] = [];
  const graph = new dagre.graphlib.Graph({ multigraph: true }).setGraph({ rankdir: "RL", nodesep: 28, ranksep: 90, marginx: 12, marginy: 12 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const [name, table] of Object.entries(schema)) {
    const all = rows(table.shape).map(({ path, field }) => ({ path, type: typeName(field), ref: refOf(field), key: path === "_id", many: field.kind === "array" }));
    // Keys and references always show; other fields as far as there is room.
    const important = all.filter((r) => r.key || r.ref);
    const rest = all.filter((r) => !r.key && !r.ref && !r.path.includes(".")).slice(0, Math.max(0, MAX - important.length));
    const lines = all.filter((r) => important.includes(r) || rest.includes(r));
    const more = all.length - lines.length;
    const h = HEAD + lines.length * LINE + (more ? LINE : 0) + 8;
    cards.set(name, { name, x: 0, y: 0, h, lines, more });
    graph.setNode(name, { width: WIDTH, height: h });
    for (const r of important) {
      const list = r.many || r.path.split(".").some((_, i, parts) => i < parts.length - 1 && all.find((a) => a.path === parts.slice(0, i + 1).join("."))?.many);
      if (r.ref) edges.push({ from: name, path: r.path, to: r.ref, many: !!list });
    }
  }
  for (const e of edges) if (e.from !== e.to) graph.setEdge(e.from, e.to, {}, `${e.from}.${e.path}`);
  dagre.layout(graph);
  for (const card of cards.values()) {
    const node = graph.node(card.name);
    card.x = node.x - WIDTH / 2;
    card.y = node.y - card.h / 2;
  }
  const { width = 0, height = 0 } = graph.graph();
  // Room on the right for lines from a table to itself.
  return { cards, edges, width: width + 40, height };
}

export function Diagram({ schema, onOpen }: { schema: SchemaJson; onOpen: (table: string) => void }) {
  const { cards, edges, width, height } = useMemo(() => layout(schema), [schema]);
  const scroller = useRef<HTMLDivElement>(null);
  // On a narrow screen start at the topmost card, not at an empty corner.
  useLayoutEffect(() => {
    const top = [...cards.values()].reduce((a, b) => (b.y < a.y ? b : a));
    scroller.current!.scrollLeft = top.x - 16;
  }, [cards]);
  const [active, setActive] = useState<string>();
  const path = (e: Edge) => {
    const a = cards.get(e.from)!;
    const b = cards.get(e.to)!;
    const y1 = a.y + HEAD + a.lines.findIndex((l) => l.path === e.path) * LINE + LINE / 2;
    const y2 = b.y + HEAD + b.lines.findIndex((l) => l.key) * LINE + LINE / 2;
    if (a === b) return `M${a.x + WIDTH} ${y1} C${a.x + WIDTH + 38} ${y1} ${a.x + WIDTH + 38} ${y2} ${a.x + WIDTH + 2} ${y2}`;
    const right = b.x >= a.x + WIDTH;
    const left = b.x + WIDTH <= a.x;
    const x1 = right || !left ? a.x + WIDTH : a.x;
    const x2 = right ? b.x : b.x + WIDTH;
    const bend = Math.max(40, Math.abs(x2 - x1) / 2);
    return `M${x1} ${y1} C${x1 + (x1 === a.x ? -bend : bend)} ${y1} ${x2 + (right ? -bend : bend)} ${y2} ${x2} ${y2}`;
  };
  const related = (name: string) => !active || name === active || edges.some((e) => (e.from === active && e.to === name) || (e.to === active && e.from === name));

  return (
    <figure class="diagram">
      <div class="scroll" ref={scroller}>
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label="Collections and their connections">
          <defs>
            <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 8 4 0 8z" /></marker>
          </defs>
          {edges.map((e) => (
            <path key={`${e.from}.${e.path}`} class={`edge${active && e.from !== active && e.to !== active ? " dim" : ""}${active && (e.from === active || e.to === active) ? " on" : ""}`} d={path(e)} marker-end="url(#arrow)">
              <title>{`${e.from}.${e.path} → ${e.to}._id${e.many ? " (several)" : ""}`}</title>
            </path>
          ))}
          {[...cards.values()].map((c) => (
            <g key={c.name} class={`card${related(c.name) ? "" : " dim"}`} transform={`translate(${c.x} ${c.y})`} tabIndex={0} role="button" aria-label={`Show details of ${c.name}`}
              onMouseEnter={() => setActive(c.name)} onMouseLeave={() => setActive(undefined)} onFocus={() => setActive(c.name)} onBlur={() => setActive(undefined)}
              onClick={() => onOpen(c.name)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(c.name); } }}>
              <rect class="body" width={WIDTH} height={c.h} rx="8" />
              <text class="title" x="12" y="22">{c.name}</text>
              <line x1="0" x2={WIDTH} y1={HEAD - 3} y2={HEAD - 3} />
              {c.lines.map((l, i) => (
                <g key={l.path} transform={`translate(0 ${HEAD + i * LINE + 15})`}>
                  <text class={l.key ? "field key" : l.ref ? "field ref" : "field"} x="12">{l.path.length > 19 ? `${l.path.slice(0, 18)}…` : l.path}</text>
                  <text class="kind" x={WIDTH - 12} text-anchor="end">{l.key ? "primary key" : l.type}</text>
                </g>
              ))}
              {c.more > 0 && <text class="kind" x="12" y={HEAD + c.lines.length * LINE + 15}>+ {c.more} more</text>}
            </g>
          ))}
        </svg>
      </div>
      <figcaption>A line runs from the field holding the reference to the document it points to. Select a collection for its details.</figcaption>
    </figure>
  );
}
