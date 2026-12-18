import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { yamlTests } from "./js-utils/vitest/yaml-tests";

export default defineConfig({
  plugins: [yamlTests()],
  test: {
    // Without this, vitest also collects the compiled copies of colocated
    // tests (e.g. dist/async.test.js) and runs them twice.
    include: [
      "js-utils/**/*.test.ts",
      "test/**/*.test.ts",
      "test/**/*.test.yaml",
    ],
    setupFiles: ["./test/setup.ts"],
  },
});
