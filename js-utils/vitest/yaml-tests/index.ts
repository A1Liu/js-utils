// Usage:
//
//   // vitest.config.ts
//   plugins: [yamlTests()],
//   test: { include: ["**/*.test.yaml"] },
//
// A file holds tests that each run steps in order. A step calls an export,
// and fails if the call throws or `expect` doesn't match, so a custom check
// is a step that throws:
//
//   env: { TZ: UTC }             # per-test overrides, restored afterwards
//   fixtures:                    # each `!fixture name` gets its own copy
//     big: 1000000
//     db: !factory               # called once per test, disposed after it
//       call: ./db.ts#open       # returns a Disposable, AsyncDisposable or null
//       args: [test]
//   lazy:                        # a step run before a test that uses its
//     seeded:                    # output with `!from`; sees the ones above it
//       call: ./rows.ts#seed
//       params: { db: !fixture db }
//   defaults:                    # merged into each step's call and params
//     call: ./math.ts#add
//     calls:                     # then into the params of the steps calling each
//       ./rows.ts#rows: { params: { db: !fixture db } }
//   tests:
//     - name: adds
//       steps:
//         - id: sum              # a function export gets `args` spread
//           args: [1, !fixture big]
//           expect: { equal: 1000001 }   # also `match:`, `throws:`, `passes:`
//         - call: ./rows.ts#rows # a `Step` export gets `run(context, params)`
//           params: { rows: [!from sum, !from seeded] }
//         - args: [0.1, 0.2]     # a known bug: passes until `expect` holds
//           expect: { todo: true, equal: 0.3 }
//
// `args: x` is `params: { args: x }`. A step's Disposable output is disposed
// after the test, with the factories' and lazy steps', last first. Paths are relative to the
// YAML file. See `parse.ts` for the full shape and `types.ts` for `Step`.

import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYamlTests } from "./parse.js";
import { SCOPE } from "./types.js";

export { YamlTestsError } from "./parse.js";
export type * from "./types.js";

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

      const { modules, lazy, tests } = parseYamlTests(source, id);
      const imports = modules.map(
        (module, index) =>
          `import * as m${index} from ${JSON.stringify(module)};`,
      );
      const moduleMap = modules
        .map((module, index) => `${JSON.stringify(module)}: m${index}`)
        .join(", ");
      // vitest reads what each function needs off the keys its first
      // parameter destructures, so they're spelled out here. Each is bound to
      // a name of its own, since an id can be a reserved word.
      const needing = (needs: Array<string>) =>
        `{ ${[SCOPE, ...needs].map((id, index) => `${id}: $${index}`).join(", ")} }`;
      const lazyFixtures = [...lazy.values()].map(
        (step) =>
          `  [${JSON.stringify(step.id)}]: async function (${needing(step.needs)}, use) { await use(await yaml$.lazy(arguments[0], ${JSON.stringify(step.id)})); },`,
      );
      const testFns = tests.map(
        (test, index) =>
          `  [async function ({ task }, use) { await yaml$.scope(arguments[0], ${index}, use); }, async function (${needing(test.needs)}) { await yaml$.test(arguments[0]); }],`,
      );

      return {
        code: [
          `import { YamlTests } from ${JSON.stringify(runtime)};`,
          ...imports,
          `const yaml$ = new YamlTests(${JSON.stringify(id)}, { ${moduleMap} });`,
          `yaml$.define({`,
          ...lazyFixtures,
          `}, [`,
          ...testFns,
          `]);`,
        ].join("\n"),
        map: null,
      };
    },
  };
}
