import { beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { parseYamlTests } from "./parse.js";
import { runTest } from "./runtime.js";
import { skip } from "./skip.js";

const log: Array<string> = [];

const modules = {
  "./m.ts": {
    add: (a: number, b: number) => a + b,
    id: (value: unknown) => value,
    fail: () => {
      throw new Error("failed");
    },
    skipping: () => skip("no database"),
    record: (entry: string) => log.push(entry),
    nothing: () => null,
    notDisposable: () => ({}),
    open: (name: string) => ({
      [Symbol.dispose]: () => {
        if (name === "bad") throw new Error("cleanup failed");
        log.push(`dispose ${name}`);
      },
    }),
  },
};

const skipped = new Error("skipped");

/** A context whose `skip` throws, standing in for vitest's. */
const skippable = () =>
  ({
    expect,
    skip: vi.fn((): never => {
      throw skipped;
    }),
  }) as unknown as TestContext & { skip: ReturnType<typeof vi.fn> };

/** Runs the first test in `source`. */
const run = (source: string, context: TestContext = skippable()) => {
  const { fixtures, tests } = parseYamlTests(source, "x.test.yaml");
  return runTest("x.test.yaml", tests[0], fixtures, modules, context);
};

describe("runTest", () => {
  beforeEach(() => {
    log.length = 0;
  });

  it("passes on a factory that makes null", async () => {
    const source = `
fixtures:
  none: !factory { call: ./m.ts#nothing }
tests:
  - name: t
    steps: [{ call: ./m.ts#id, args: [!fixture none], expect: { equal: null } }]
`;

    await expect(run(source)).resolves.toBeUndefined();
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

  it("gives a step the error it expected", async () => {
    const source = `
tests:
  - name: t
    steps:
      - { id: s, call: ./m.ts#fail, expect: { throws: failed } }
      - { call: ./m.ts#id, args: [!from s.message], expect: { equal: failed } }
`;

    await expect(run(source)).resolves.toBeUndefined();
  });

  it("fails on a path through nothing, at the reference", async () => {
    const source = `
tests:
  - name: t
    steps:
      - { id: s, call: ./m.ts#nothing }
      - { call: ./m.ts#id, args: [!from s.a] }
`;
    const error = await run(source).catch((error: Error) => error);

    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("s is null, so it has no a");
    expect((error as Error).stack).toContain("x.test.yaml:6:41");
  });

  it.each([
    ["a step", "", "{ call: ./m.ts#skipping }"],
    [
      "a step expecting a throw",
      "",
      "{ call: ./m.ts#skipping, expect: { throws: true } }",
    ],
    ["a step in a failing test", "fails: true", "{ call: ./m.ts#skipping }"],
  ])("skips the test from %s, after cleanups", async (_, mode, step) => {
    const context = skippable();
    const source = `
fixtures:
  db: !factory { call: ./m.ts#open, args: [db] }
tests:
  - name: t
    ${mode}
    steps: [{ call: ./m.ts#id, args: [!fixture db] }, ${step}]
`;

    await expect(run(source, context)).rejects.toBe(skipped);
    expect(context.skip).toHaveBeenCalledWith("no database");
    expect(log).toEqual(["dispose db"]);
  });

  it("fails on a throwing cleanup and still runs the other cleanups", async () => {
    const source = `
fixtures:
  good: !factory { call: ./m.ts#open, args: [good] }
  bad: !factory { call: ./m.ts#open, args: [bad] }
tests:
  - name: t
    steps: [{ call: ./m.ts#id, args: [[!fixture good, !fixture bad]] }]
`;

    await expect(run(source)).rejects.toThrow("cleanup failed");
    expect(log).toEqual(["dispose good"]);
  });

  it("fails when a factory returns something not disposable", async () => {
    const source = `
fixtures:
  plain: !factory { call: ./m.ts#notDisposable }
tests: [{ name: t, steps: [{ call: ./m.ts#id, args: [!fixture plain] }] }]
`;

    await expect(run(source)).rejects.toThrow(
      "./m.ts#notDisposable returned neither a Disposable nor an AsyncDisposable",
    );
  });

  describe("with fails", () => {
    it.each([
      [
        "an expectation fails",
        "{ call: ./m.ts#add, args: [1, 2], expect: { equal: 4 } }",
      ],
      [
        "a call throws unexpectedly",
        "{ call: ./m.ts#fail, expect: { equal: 1 } }",
      ],
      [
        "an expected throw doesn't happen",
        "{ call: ./m.ts#add, args: [1, 2], expect: { throws: true } }",
      ],
      ["a check step throws", "{ call: ./m.ts#fail }"],
    ])("passes when %s", async (_, step) => {
      const source = `tests: [{ name: t, fails: true, steps: [${step}] }]`;

      await expect(run(source)).resolves.toBeUndefined();
    });

    it("fails when the test passes", async () => {
      const source = `
tests:
  - name: t
    fails: true
    steps: [{ call: ./m.ts#add, args: [1, 2], expect: { equal: 3 } }]
`;

      await expect(run(source)).rejects.toThrow(
        "expected this test to fail, but it passed",
      );
    });

    it("fails when its args can't be evaluated", async () => {
      const source = `
tests:
  - name: t
    fails: true
    steps: [{ call: ./m.ts#add, args: [!fixture typo, 1] }]
`;

      await expect(run(source)).rejects.toThrow("no fixture named typo");
    });

    it("fails when a cleanup throws", async () => {
      const source = `
fixtures:
  bad: !factory { call: ./m.ts#open, args: [bad] }
tests:
  - name: t
    fails: true
    steps: [{ call: ./m.ts#id, args: [!fixture bad], expect: { equal: 1 } }]
`;

      await expect(run(source)).rejects.toThrow("cleanup failed");
    });
  });
});
