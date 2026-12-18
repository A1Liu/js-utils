// A vitest plugin that runs `*.test.yaml` files as test files.
//
//   // vitest.config.ts
//   plugins: [yamlTests()],
//   test: { include: ["**/*.test.yaml"] },
//
// A file holds tests that each call a function and check the outcome:
//
//   call: ./math.ts#add          # or `runner: ./harness.ts#run` + `params:`
//   env: { TZ: UTC }             # per-test overrides, restored afterwards
//   fixtures:                    # each `!fixture name` gets its own copy
//     big: 1000000
//     db: !factory               # called once per test, disposed after it
//       call: ./db.ts#open       # returns a Disposable or AsyncDisposable
//       args: [test]
//   tests:
//     - name: adds
//       args: [1, !fixture big]
//       verify:
//         - equal: 1000001       # also `match:` (subset) and `throws:`
//         - verifier: ./rows.ts#rows
//           expected: [...]
//
// Paths are relative to the YAML file. See `compile.ts` for the full shape
// and `types.ts` for the runner and verifier signatures.

import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { compileYamlTests } from "./compile.js";

export { YamlTestsError } from "./compile.js";
export type * from "./types.js";

export interface YamlTestsOptions {
  /** Which files to compile. Defaults to `*.test.yaml` and `*.test.yml`. */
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

      const { modules } = compileYamlTests(source, id);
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
