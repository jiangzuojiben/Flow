import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/**/*.test.ts", "packages/**/*.test.ts", "scripts/**/*.test.mjs"],
    // Prevent tests from accidentally passing by picking up real CLIs installed on a developer machine.
    env: {
      FLOW_TEST_ISOLATE_HOST_CLIS: "1",
    },
    // Each Git and TeamWork test launches its own subprocesses. Bound their
    // combined startup and disk contention on high-core Windows hosts.
    maxWorkers: process.platform === "win32" ? Math.max(1, Math.min(5, availableParallelism() - 1)) : undefined,
    testTimeout: 45_000,
    hookTimeout: 20_000,
  },
});
