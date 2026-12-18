import { yamlTests } from "@a1liu/js-utils/vitest/yaml-tests";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [yamlTests()],
  test: {
    include: ["**/*.test.ts", "**/*.test.yaml"],
    setupFiles: ["./setup.ts"],
  },
});
