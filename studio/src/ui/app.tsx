import { useEffect, useState } from "preact/hooks";
import type { ComponentType } from "preact";
import type { IndexInfo, Info } from "../shared/schema.js";
import type { Backend } from "./backend.js";
import { DatabasePage } from "./database-page.js";
import { Engine, plannedIndexes } from "./engine.js";

export interface Session {
  backend: Backend;
  info: Info;
  engine: Engine;
  planned: Record<string, IndexInfo[]>;
}

interface PlaygroundProps {
  session: Session;
  /** Code handed over from the database page. */
  incoming?: { code: string };
}

const readRoute = () => (location.hash.startsWith("#/playground") ? "playground" : "database");

export function App({ connect }: { connect: () => Promise<Backend> }) {
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState<string>();
  const [route, setRoute] = useState(readRoute);
  const [incoming, setIncoming] = useState<{ code: string }>();
  // The editor is large, so it is loaded only when the playground is opened for the first time.
  const [Playground, setPlayground] = useState<ComponentType<PlaygroundProps>>();

  useEffect(() => {
    connect().then(async (backend) => {
      const info = await backend.info();
      setSession({ backend, info, engine: new Engine(info.schema, backend), planned: await plannedIndexes(info.schema) });
    }).catch((e: Error) => setError(e.message));
    const onHash = () => setRoute(readRoute());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (route !== "playground" || Playground) return;
    import("./playground.js").then((m) => setPlayground(() => m.Playground)).catch((e: Error) => setError(e.message));
  }, [route]);

  const tryCode = (code: string) => {
    setIncoming({ code });
    location.hash = "#/playground";
  };

  return (
    <>
      <header class="top">
        <a class="brand" href="#/database"><span class="mark" aria-hidden="true" />aggmate studio</a>
        <nav aria-label="Pages">
          <a href="#/database" aria-current={route === "database" ? "page" : undefined}>Database</a>
          <a href="#/playground" aria-current={route === "playground" ? "page" : undefined}>Playground</a>
        </nav>
        {session && (
          <span class="where" title={session.info.mode === "demo" ? "Example data. Queries run in your browser, not in MongoDB." : "Connected to MongoDB, read only"}>
            <i class={session.info.mode} />{session.info.mode === "demo" ? "Demo data, runs in your browser" : session.info.database}
          </span>
        )}
      </header>
      {error ? <main class="notice"><h1>The studio could not start</h1><p>{error}</p></main>
        : !session ? <main class="notice"><p>Reading the schema…</p></main>
          : (
            <>
              {route === "database" && <DatabasePage session={session} onTry={tryCode} />}
              {/* Stays mounted, so that the query and its result survive a look at the schema. */}
              {Playground
                ? <div hidden={route !== "playground"}><Playground session={session} incoming={incoming} /></div>
                : route === "playground" && <main class="notice"><p>Loading the editor…</p></main>}
            </>
          )}
    </>
  );
}
