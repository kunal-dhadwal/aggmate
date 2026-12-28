import { defineConfig } from "vitest/config";

export default defineConfig({
  // The first run downloads a real MongoDB binary, hence the long hook timeout.
  test: { include: ["test/**/*.test.ts"], hookTimeout: 600_000, testTimeout: 60_000,
    // Server 8.3.16 gives equal values different ranks when a longer $sort follows $rank, also without aggmate (see README).
    env: { MONGOMS_VERSION: "7.0.24" } },
});
