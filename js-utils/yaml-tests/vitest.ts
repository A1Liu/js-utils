// Usage:
//
//   // vitest.config.ts
//   import { yamlTests } from "@a1liu/js-utils/yaml-tests/vitest";
//   plugins: [yamlTests()],
//   test: { include: ["**/*.test.yaml"] },
//
// A file holds tests that each run steps in order. A step calls an export,
// and fails if the call throws or `expect` doesn't match, so a custom check
// is a step that throws:
//
//   concurrent: true             # run the tests at once
//   env: { TZ: UTC }             # for every test, restored afterwards; null unsets
//   fixtures:                    # steps run once per test, when `!from` first
//     big: { value: 1000000 }    # uses them; each can use the ones above it.
//     db:                        # `value` returns its expression, without a
//       call: ./db.ts#open       # call or defaults. What a fixture returns is
//       args: [test]             # disposed after the test if disposable
//     seeded: { call: ./rows.ts#seed, params: { db: !from db } }
//   defaults:
//     tests:                     # merged into each test step's call and params
//       call: ./math.ts#add
//     calls:                     # then into the params of the steps calling
//                                # each, fixtures included
//       ./rows.ts#rows: { params: { db: !from db } }
//   tests:
//     - name: adds
//       overrides:               # fixture steps for this test only, as lazy
//         big: { value: 2000000 } # as the file's
//       steps:
//         - id: sum              # a function export gets `args` spread
//           args: [1, !from big]
//           expect: { equal: 2000001 }   # also `match:`, `throws:` (`false` checks it returns),
//                                        # `arrayEqualsUnordered:`
//         - call: ./rows.ts#rows # a `Step` export gets `run(context, params)`,
//                                # checked first if it has a `params` schema
//           params: { rows: [!from sum, !from seeded] }
//         - args: [0.1, 0.2]     # a known bug: passes until `expect` holds
//           expect: { todo: true, equal: 0.3 }
//     - name: subtracts          # a one-step test can put its step inline,
//       call: ./math.ts#sub      # without `steps` or `id`
//       args: [3, 1]
//       expect: { equal: 2 }
//       mode: skip               # or `only`; `run` is the default
//
// `args: x` is `params: { args: x }`. A step's Disposable output is disposed
// after the test, with the fixtures', last first. Paths are relative to the
// YAML file. A call can name a property of an export, like
// `./m.ts#mock.calls`, and a function there is called on what holds it.
// See `parse.ts` for the full shape and `types.ts` for `Step`.

import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYamlTests } from "./parse.js";

export interface YamlTestsOptions {
  /** Which files to transform. Defaults to `*.test.yaml` and `*.test.yml`. */
  include?: RegExp;
}

const here = fileURLToPath(import.meta.url);
const runtime = here
  .slice(0, -extname(here).length)
  .replace(/vitest$/, "runtime");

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
