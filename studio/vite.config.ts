import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// `vite build` makes the UI served by the package; `--mode demo` makes a site that needs no server at all.
export default defineConfig(({ mode }) => ({
  base: "./",
  plugins: [preact()],
  // The library itself runs in the browser; only the parts of the driver it needs are provided.
  resolve: { alias: { mongodb: at("./src/shims/mongodb.ts") } },
  build: { outDir: mode === "demo" ? "dist-demo" : "dist/ui", emptyOutDir: true, chunkSizeWarningLimit: 10_000, target: "es2022" },
  worker: { format: "es" as const },
}));
