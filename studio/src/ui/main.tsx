import { render } from "preact";
import { App } from "./app.js";
import type { Backend } from "./backend.js";
import { httpBackend } from "./backend.js";
import "./style.css";

const start = async (): Promise<Backend> =>
  import.meta.env.MODE === "demo" ? (await import("../demo/backend.js")).demoBackend() : httpBackend();

render(<App connect={start} />, document.getElementById("app")!);
