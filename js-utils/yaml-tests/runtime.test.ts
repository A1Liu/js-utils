import { beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { parseYamlTests } from "./parse.js";
import { runTest } from "./runtime.js";
import type { Step } from "./types.js";

const log: Array<string> = [];

const capture: Step = { run: (_, params) => params };

const modules = {
  "./m.ts": {
    add: (a: number, b: number) => a + b,
    id: (value: unknown) => value,
    fail: () => {
      throw new Error("failed");
    },
    skipping: { run: ({ skip }) => skip("no database") } satisfies Step,
    capture,
    notAStep: { name: "x" },
    record: (entry: string) => log.push(entry),
    nothing: () => null,
    notDisposable: () => ({}),
    open: (name: string) => ({
      name,
      [Symbol.dispose]: () => {
        if (name === "bad") throw new Error("cleanup failed");
        log.push(`dispose ${name}`);
      },
    }),
  },
};

const skipped = Object.assign(new Error("skipped"), {
  code: "VITEST_PENDING",
});

/** A context whose `skip` throws, standing in for vitest's. */
const skippable = () =>
  ({
    expect,
    skip: vi.fn((): never => {
      throw skipped;
    }),
    annotate: vi.fn(async () => {}),
  }) as unknown as TestContext & {
    skip: ReturnType<typeof vi.fn>;
    annotate: ReturnType<typeof vi.fn>;
  };

/** Runs the first test in `source`. */
const run = (source: string, context: TestContext = skippable()) => {
  const parsed = parseYamlTests(source, "x.test.yaml");
  return runTest("x.test.yaml", parsed.tests[0], parsed, modules, context);
};

describe("runTest", () => {
  beforeEach(() => {
    log.length = 0;
  });
});
