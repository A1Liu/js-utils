// Usage:
//
//   // vitest.config.ts
//   plugins: [yamlTests()],
//   test: { include: ["**/*.test.yaml"] },
//
// A file holds tests that each run steps in order. A step calls a function,
// and fails if the call throws or `expect` doesn't match, so a custom check
// is a step that throws. A fixture is a call shared by a test's steps:
//
//   env: { TZ: UTC }             # per-test overrides, restored afterwards
//   fixtures:                    # may use fixtures declared above it
//     db:
//       call: ./db.ts#open
//       args: [main]             # called once per test, on first use
//       cleanup: ./db.ts#close   # gets the output; else it's disposed, if it can be
//   tests:
//     - name: inserts
//       steps:
//         - id: insert
//           call: ./db.ts#insert
//           args: [!fixture db, { id: 1 }]
//           expect: { match: { id: 1 } }   # also `equal:` and `throws:`
//         - call: ./db.ts#expectRows
//           args: [!fixture db, [!from insert.id]]
//
// Paths are relative to the YAML file. See `parse.ts` for the full shape.
// A step or fixture calls `skip(note)` to skip its test.

import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYamlTests } from "./parse.js";

export { YamlTestsError } from "./parse.js";
export { skip } from "./skip.js";

export interface YamlTestsOptions {
  /** Which files to transform. Defaults to `*.test.yaml` and `*.test.yml`. */
  include?: RegExp;
}

const here = fileURLToPath(import.meta.url);
const runtime = here
  .slice(0, -extname(here).length)
  .replace(/index$/, "runtime");

/** Structurally a vite `Plugin`, so this module needs no vite types. */
export interface YamlTestsPlugin {
  name: string;
  enforce: "pre";
  transform(
    source: string,
    id: string,
  ): { code: string; map: null } | undefined;
}

export function yamlTests(options: YamlTestsOptions = {}): YamlTestsPlugin {
  const include = options.include ?? /\.test\.ya?ml$/;

  return {
    name: "a1liu:yaml-tests",
    enforce: "pre",
    transform(source, id) {
      if (id.includes("?") || !include.test(id)) return;

      const { modules } = parseYamlTests(source, id);
      const imports = modules.map(
        (module, index) =>
          `import * as m${index} from ${JSON.stringify(module)};`,
      );
      const moduleMap = modules
        .map((module, index) => `${JSON.stringify(module)}: m${index}`)
        .join(", ");

      return {
        code: [
          `import { defineYamlTests } from ${JSON.stringify(runtime)};`,
          ...imports,
          `defineYamlTests(${JSON.stringify(id)}, { ${moduleMap} });`,
        ].join("\n"),
        map: null,
      };
    },
  };
}
