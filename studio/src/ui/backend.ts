import { BSON } from "mongodb";
import type { Info } from "../shared/schema.js";

type Doc = Record<string, any>;

export interface RunResult {
  docs: Doc[];
  /** Time in the database, without the network. */
  ms: number;
  /** More documents matched than were returned. */
  truncated: boolean;
}

export interface Backend {
  info(): Promise<Info>;
  run(collection: string, pipeline: Doc[]): Promise<RunResult>;
  /** Missing when there is no real MongoDB behind it. */
  explain?(collection: string, pipeline: Doc[]): Promise<Doc>;
}

export function httpBackend(): Backend {
  const call = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`./api/${path}`, body === undefined ? {} : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: BSON.EJSON.stringify(body as Doc),
    });
    const text = await res.text();
    let value: any;
    try {
      value = BSON.EJSON.parse(text);
    } catch {
      throw new Error(`The server answered with status ${res.status}`);
    }
    if (!res.ok) throw new Error(value?.error ?? `The server answered with status ${res.status}`);
    return value as T;
  };
  return {
    info: () => call("info"),
    run: (collection, pipeline) => call("run", { collection, pipeline }),
    explain: (collection, pipeline) => call("explain", { collection, pipeline }),
  };
}
