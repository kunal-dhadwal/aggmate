import { defineConfig } from "vitest/config";

export default defineConfig({
  // The first run downloads a real MongoDB binary, hence the long hook timeout.
  test: { include: ["test/**/*.test.ts"], hookTimeout: 600_000, testTimeout: 60_000 },
});
