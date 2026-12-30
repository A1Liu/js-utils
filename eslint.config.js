import comments from "@eslint-community/eslint-plugin-eslint-comments/configs";
import functional from "eslint-plugin-functional";
import tseslint from "typescript-eslint";

const stillThrowing = [
  "js-utils/async.ts",
  "js-utils/contention.ts",
  "js-utils/postgres/queue.ts",
  "js-utils/store.ts",
  "js-utils/yaml-tests/parse.ts",
  "js-utils/yaml-tests/postgres.ts",
  "js-utils/yaml-tests/runtime.ts",
  "js-utils/yaml-tests/tree.ts",
  "js-utils/zustand/idb-store.ts",
];

export default tseslint.config(
  { ignores: ["**/dist/**"] },
  {
    files: ["js-utils/**/*.ts"],
    ignores: ["**/*.test.ts"],
    extends: [comments.recommended],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true },
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    plugins: { functional },
    rules: {
      "@eslint-community/eslint-comments/require-description": "error",
      "functional/no-throw-statements": "error",
      "functional/no-try-statements": "error",
    },
  },
  {
    files: stillThrowing,
    rules: {
      "functional/no-throw-statements": "off",
      "functional/no-try-statements": "off",
    },
  },
);
