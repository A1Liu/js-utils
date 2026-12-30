// Steps the runner's own suites call on a folder of YAML files under test,
// with the folder relative to the suite. Each file ends with a top-level
// `expect`, which the runner ignores, saying what the step makes of it:
//
//   tests: { name: a }
//   expect: { throws: true }
//
// `expect` takes the step's `equal`, `match` or `throws`, or a list of them,
// and `at` picks the part of the result a check looks at:
//
//   expect:
//     - match: { modules: [./m.ts] }
//     - { at: tests.0.env, equal: { A: a } }
//
// Results leave out undefined fields and write locations as `line:column`.
// `parse` with `locations: false` writes each location as `true`, so tests
// written at different places can compare equal.

import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseDocument } from "yaml";
import { expect, type TestContext } from "vitest";
import { z } from "zod";
import {
  parseYamlTests,
  runTest,
  YamlTestsError,
} from "@a1liu/js-utils/yaml-tests/_internal";
import type { Step } from "@a1liu/js-utils/yaml-tests";

const Folder = z.object({ folder: z.string() }).strict();
const ParseParams = Folder.extend({ locations: z.boolean().optional() });

const Check = z
  .object({
    at: z.string(),
    equal: z.unknown(),
    match: z.unknown(),
    throws: z.literal(true),
  })
  .partial()
  .strict()
  .refine(
    (check) =>
      ["equal", "match", "throws"].filter((key) => Object.hasOwn(check, key))
        .length === 1,
    "a check takes one of equal, match and throws",
  )
  .refine(
    (check) => !(check.at !== undefined && check.throws !== undefined),
    "throws can't go with at",
  );
const Expect = z.union([Check, z.array(Check)]);

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

/** Parses each file. The parser only throws `YamlTestsError`s. */
export const parse: Step<z.input<typeof ParseParams>> = {
  run: (context, params) => {
    const { locations = true, ...folder } = ParseParams.parse(params);
    return checkEach(context, folder, async (source, name) => {
      try {
        return plain(parseYamlTests(source, name), locations);
      } catch (error) {
        context.expect
          .soft(error, `${name} threw something else`)
          .toBeInstanceOf(YamlTestsError);
        throw error;
      }
    });
  },
};

const log: Array<unknown> = [];

/** Adds `entry` to the running test's `log`. */
export function record(entry: unknown): void {
  log.push(entry);
}

interface TestOutcome {
  status: "passed" | "failed" | "skipped";
  /** What the test passed to `skip`. */
  note?: string;
  error?: ErrorData;
  log?: Array<unknown>;
  annotations?: Array<{ type?: string }>;
}

interface ErrorData {
  name: string;
  errors?: Array<ErrorData>;
}

/**
 * Runs every test in each file, whatever its mode, and gives each one's
 * outcome by name. A test's `log` is what its steps `record`.
 */
export const run: Step<z.input<typeof Folder>> = {
  run: (context, params) =>
    checkEach(context, params, async (source, name, path) => {
      const parsed = parseYamlTests(source, name);
      const modules: Record<string, Record<string, unknown>> = {};
      for (const module of parsed.modules) {
        const specifier = module.startsWith(".")
          ? resolve(dirname(path), module)
          : module;
        modules[module] = await import(/* @vite-ignore */ specifier);
      }

      const outcomes: Record<string, TestOutcome> = {};
      for (const spec of parsed.tests) {
        if (Object.hasOwn(outcomes, spec.name)) {
          throw new Error(`${name} has two tests named ${spec.name}`);
        }
        outcomes[spec.name] = await testOutcome(spec.name, (context) =>
          runTest(name, spec, parsed, modules, context),
        );
      }
      return outcomes;
    }),
};

/** Checks what `outcome` makes of each file against the file's `expect`. */
async function checkEach(
  context: TestContext,
  params: unknown,
  outcome: (source: string, name: string, path: string) => Promise<unknown>,
): Promise<void> {
  const folder = resolve(
    dirname(context.task.file.filepath),
    Folder.parse(params).folder,
  );
  const names = (await readdir(folder)).filter((name) =>
    name.endsWith(".yaml"),
  );
  if (names.length === 0) throw new Error(`${folder} has no YAML files`);

  for (const name of names.sort()) {
    const path = resolve(folder, name);
    const source = await readFile(path, "utf8");
    const checks = Expect.safeParse(parseDocument(source).toJS()?.expect);
    if (!checks.success) {
      context.expect
        .soft(checks.error.issues, `${name} needs a valid expect`)
        .toEqual([]);
      continue;
    }

    let result: Outcome;
    try {
      result = { ok: true, value: await outcome(source, name, path) };
    } catch (error) {
      result = { ok: false, error };
    }
    for (const check of [checks.data].flat())
      verify(context, name, result, check);
  }
}

function verify(
  context: TestContext,
  name: string,
  result: Outcome,
  check: z.output<typeof Check>,
): void {
  const soft = context.expect.soft;
  if (check.throws) {
    soft(result, `${name} should throw`).toMatchObject({ ok: false });
    return;
  }

  soft(result, `${name} shouldn't throw`).toMatchObject({ ok: true });
  if (!result.ok) return;
  const label = check.at === undefined ? name : `${name} at ${check.at}`;
  const value = (check.at?.split(".") ?? []).reduce<unknown>(
    (value, key) => (value as Record<string, unknown> | undefined)?.[key],
    result.value,
  );
  if (Object.hasOwn(check, "equal")) soft(value, label).toEqual(check.equal);
  else soft(value, label).toMatchObject(check.match as object);
}

async function testOutcome(
  name: string,
  body: (context: TestContext) => Promise<void>,
): Promise<TestOutcome> {
  log.length = 0;
  const annotations: Array<{ type?: string }> = [];
  const skipped = Object.assign(new Error("skipped"), {
    code: "VITEST_PENDING",
  });
  let note: string | undefined;
  const context = {
    task: { name },
    expect,
    skip: (reason?: string): never => {
      note = reason;
      throw skipped;
    },
    annotate: async (_message: string, type?: string) => {
      annotations.push({ type });
    },
  } as unknown as TestContext;

  const withRecords = (result: TestOutcome): TestOutcome => ({
    ...result,
    ...(log.length > 0 && { log: [...log] }),
    ...(annotations.length > 0 && { annotations }),
  });
  try {
    await body(context);
    return withRecords({ status: "passed" });
  } catch (error) {
    if (error !== skipped) {
      return withRecords({ status: "failed", error: errorData(error) });
    }
    return withRecords({ status: "skipped", ...(note && { note }) });
  }
}

function errorData(error: unknown): ErrorData {
  if (!(error instanceof Error)) return { name: typeof error };
  return {
    name: error.name,
    ...(error instanceof AggregateError && {
      errors: error.errors.map(errorData),
    }),
  };
}

/** Maps as objects and locations as `line:column`, without undefined fields. */
function plain(value: unknown, locations = true): unknown {
  if (value instanceof Map) value = Object.fromEntries(value);
  if (Array.isArray(value)) return value.map((item) => plain(item, locations));
  if (typeof value !== "object" || value === null) return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const { line, column, ...rest } = value as Record<string, unknown>;
  if (typeof line === "number" && typeof column === "number") {
    if (Object.keys(rest).length === 0) {
      return locations ? `${line}:${column}` : true;
    }
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, field]) =>
      field === undefined ? [] : [[key, plain(field, locations)]],
    ),
  );
}
