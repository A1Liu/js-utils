// Steps the runner's own `*.test.yaml` suites call on YAML files under test,
// with paths relative to the suite. Each returns plain data with no undefined
// fields, so `equal` can check it whole.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expect, type TestContext } from "vitest";
import { z } from "zod";
import {
  parseYamlTests,
  runTest,
  YamlTestsError,
} from "@a1liu/js-utils/vitest/yaml-tests/_internal";
import type { Step } from "@a1liu/js-utils/vitest/yaml-tests";

const File = z.object({ file: z.string() }).strict();
const Folder = z.object({ folder: z.string() }).strict();

/** What the parser made of `file`, as `plain` data. */
export const parse: Step<z.input<typeof File>> = {
  run: (context, params) => {
    const { file } = File.parse(params);
    return plain(parseYamlTests(readFileSync(at(context, file), "utf8"), file));
  },
};

/**
 * Each file in `folder` by name, with the first line of its parse error,
 * minus the file name it starts with.
 */
export const rejections: Step<z.input<typeof Folder>> = {
  run: (context, params) => {
    const folder = at(context, Folder.parse(params).folder);
    const names = readdirSync(folder).filter((name) => name.endsWith(".yaml"));
    return Object.fromEntries(
      names.sort().map((name) => [name, rejection(folder, name)]),
    );
  },
};

function rejection(folder: string, name: string): string {
  try {
    parseYamlTests(readFileSync(resolve(folder, name), "utf8"), name);
    return "parsed";
  } catch (error) {
    if (!(error instanceof YamlTestsError)) return String(error);
    const [line] = error.message.split("\n");
    if (!line.startsWith(`${name}:`)) return `without the file name: ${line}`;
    return line.slice(name.length + 1).trimStart();
  }
}

const log: Array<unknown> = [];
let current: TestContext | undefined;

/** The context `run` gives the test it's running. */
export function currentContext(): TestContext | undefined {
  return current;
}

/** Adds `entry` to the running test's `log`. */
export function record(entry: unknown): void {
  log.push(entry);
}

export interface Outcome {
  status: "passed" | "failed" | "skipped";
  /** What the test passed to `skip`. */
  note?: string;
  error?: ErrorData;
  log?: Array<unknown>;
  annotations?: Array<{ message: string; type?: string }>;
}

export interface ErrorData {
  name: string;
  message: string;
  /** The YAML frames in its stack: `label line:column`. */
  at?: Array<string>;
  errors?: Array<ErrorData>;
}

/**
 * Each test in `file` by name, with how it ended. Runs every test, whatever
 * its mode; a test's `log` is what its steps `record`.
 */
export const run: Step<z.input<typeof File>> = {
  async run(context, params) {
    const { file } = File.parse(params);
    const path = at(context, file);
    const parsed = parseYamlTests(readFileSync(path, "utf8"), file);
    const modules: Record<string, Record<string, unknown>> = {};
    for (const module of parsed.modules) {
      const specifier = module.startsWith(".")
        ? resolve(dirname(path), module)
        : module;
      modules[module] = await import(/* @vite-ignore */ specifier);
    }

    const outcomes: Record<string, Outcome> = {};
    for (const spec of parsed.tests) {
      if (Object.hasOwn(outcomes, spec.name)) {
        throw new Error(`${file} has two tests named ${spec.name}`);
      }
      outcomes[spec.name] = await outcome(file, spec.name, (context) =>
        runTest(file, spec, parsed, modules, context),
      );
    }
    return outcomes;
  },
};

async function outcome(
  file: string,
  name: string,
  body: (context: TestContext) => Promise<void>,
): Promise<Outcome> {
  log.length = 0;
  const annotations: Array<{ message: string; type?: string }> = [];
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
    annotate: async (message: string, type?: string) => {
      annotations.push({ message, type });
    },
  } as unknown as TestContext;
  current = context;

  const withRecords = (result: Outcome): Outcome => ({
    ...result,
    ...(log.length > 0 && { log: [...log] }),
    ...(annotations.length > 0 && { annotations }),
  });
  try {
    await body(context);
    return withRecords({ status: "passed" });
  } catch (error) {
    if (error !== skipped) {
      return withRecords({ status: "failed", error: errorData(file, error) });
    }
    return withRecords({ status: "skipped", ...(note && { note }) });
  }
}

function errorData(file: string, error: unknown): ErrorData {
  if (!(error instanceof Error)) {
    return { name: typeof error, message: String(error) };
  }
  const frame = /^\s+at (\S+) \((.*):(\d+):(\d+)\)$/;
  const at = (error.stack ?? "").split("\n").flatMap((line) => {
    const match = frame.exec(line);
    return match?.[2] === file ? [`${match[1]} ${match[3]}:${match[4]}`] : [];
  });
  return {
    name: error.name,
    message: error.message,
    ...(at.length > 0 && { at }),
    ...(error instanceof AggregateError && {
      errors: error.errors.map((inner) => errorData(file, inner)),
    }),
  };
}

/** Its argument, so `expect` can check part of an output reached with `!from`. */
export function value(value: unknown): unknown {
  return value;
}

function at(context: TestContext, path: string): string {
  return resolve(dirname(context.task.file.filepath), path);
}

/** Maps as objects and locations as `line:column`, without undefined fields. */
function plain(value: unknown): unknown {
  if (value instanceof Map) value = Object.fromEntries(value);
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const { line, column, ...rest } = value as Record<string, unknown>;
  if (typeof line === "number" && typeof column === "number") {
    if (Object.keys(rest).length === 0) return `${line}:${column}`;
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, field]) =>
      field === undefined ? [] : [[key, plain(field)]],
    ),
  );
}
