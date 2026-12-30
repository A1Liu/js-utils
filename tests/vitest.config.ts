import { yamlTests } from "@a1liu/js-utils/yaml-tests/vitest";
import { defineConfig } from "vitest/config";

// Load DATABASE_URL (and anything else) from a local .env file when present.
// Test workers inherit it.
try {
  process.loadEnvFile(new URL("../.env", import.meta.url));
} catch {
  // No .env file; rely on the ambient environment.
}

export default defineConfig({
  plugins: [yamlTests()],
  test: {
    include: ["**/*.test.ts", "**/*.test.yaml"],
    // harness.ts reads the cases in `x/y/` for `x/y.test.yaml` at run time.
    watchTriggerPatterns: [
      {
        pattern: /yaml-tests\/([^/]+\/[^/]+)\/.+\.ya?ml$/,
        testsToRun: (_file: string, match: RegExpMatchArray) =>
          `yaml-tests/${match[1]}.test.yaml`,
      },
    ],
  },
});
