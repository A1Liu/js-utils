import { defineConfig } from "vitest/config";
import { yamlTests } from "./vitest/yaml-tests/index.js";

export default defineConfig({
  plugins: [yamlTests()],
  test: { include: ["**/*.test.ts", "**/*.test.yaml"] },
});
