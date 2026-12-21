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

  it("disposes step outputs when a later step fails", async () => {
    const source = `
tests:
  - name: t
    steps:
      - { call: ./m.ts#open, args: [first] }
      - { call: ./m.ts#fail }
`;

    await expect(run(source)).rejects.toThrow("failed");
    expect(log).toEqual(["dispose first"]);
  });

  it.each([
    ["its expect fails", "{ match: { name: b } }"],
    ["it returns instead of throwing", "{ throws: true }"],
    ["its todo expect doesn't hold", "{ todo: true, equal: 1 }"],
    ["it has no output for a todo throw", "{ todo: true, throws: true }"],
    ["its todo passes holds", "{ todo: true, passes: true }"],
  ])("disposes a step's output when %s", async (_, expectation) => {
    const source = `
tests:
  - name: t
    steps: [{ call: ./m.ts#open, args: [a], expect: ${expectation} }]
`;

    await run(source).catch(() => {});
    expect(log).toEqual(["dispose a"]);
  });

  it("stops at the first failing step", async () => {
    const source = `
tests:
  - name: t
    steps:
      - { call: ./m.ts#add, args: [1, 2], expect: { equal: 4 } }
      - { call: ./m.ts#record, args: [second] }
`;

    await expect(run(source)).rejects.toThrow("expected 3 to deeply equal 4");
    expect(log).toEqual([]);
  });

  it("fails on a throwing cleanup and still runs the other cleanups", async () => {
    const source = `
fixtures:
  good: !call { call: ./m.ts#open, args: [good] }
  bad: !call { call: ./m.ts#open, args: [bad] }
tests:
  - name: t
    steps: [{ call: ./m.ts#id, args: [[!from good, !from bad]] }]
`;

    await expect(run(source)).rejects.toThrow("cleanup failed");
    expect(log).toEqual(["dispose good"]);
  });

  it("passes a step that returns, and fails one that throws", async () => {
    const source = (call: string) => `
tests:
  - name: t
    steps: [{ ${call}, expect: { passes: true } }]
`;

    await expect(
      run(source("call: ./m.ts#add, args: [1, 2]")),
    ).resolves.toBeUndefined();
    await expect(run(source("call: ./m.ts#fail"))).rejects.toThrow("failed");
  });
});
