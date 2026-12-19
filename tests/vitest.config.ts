import { yamlTests } from "@a1liu/js-utils/vitest/yaml-tests";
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
  },
});
