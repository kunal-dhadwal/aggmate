import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/server/index.ts" },
  format: ["esm", "cjs"],
  target: "node18",
  dts: true,
  shims: true,
  external: ["mongodb"],
});
