import { describe, expect, it, type TestContext } from "vitest";
import { parseYamlTests } from "./parse.js";
import { runTest } from "./runtime.js";
import type { Runner } from "./types.js";

const log: Array<string> = [];

const throwingCleanup: Runner = (_, { onCleanup }) => {
  onCleanup(() => log.push("first"));
  onCleanup(() => {
    throw new Error("cleanup failed");
  });
};

const skipError = Object.assign(new Error("skipped"), {
  code: "VITEST_PENDING",
});

const skipping: Runner = (_, { test }) => test.skip();

const modules = {
  "./m.ts": {
    add: (a: number, b: number) => a + b,
    id: (value: unknown) => value,
    throwingCleanup,
    skipping,
    nothing: () => null,
    notDisposable: () => ({}),
  },
};

/** Runs the first test in `source` inside the current vitest test. */
const run = (source: string, context: TestContext) => {
  const { fixtures, tests } = parseYamlTests(source, "x.test.yaml");
  return runTest("x.test.yaml", tests[0], fixtures, modules, context);
};

describe("runTest", () => {
  it("passes on a factory that makes null", async (context) => {
    const source = `
call: ./m.ts#id
fixtures:
  none: !factory { call: ./m.ts#nothing }
tests: [{ name: t, args: [!fixture none], verify: [{ equal: null }] }]
`;

    await expect(run(source, context)).resolves.toBeUndefined();
  });

  it.each([
    ["a throws verifier", "verify: [{ throws: true }]"],
    ["fails", "fails: true"],
  ])("lets a runner's skip through %s", async (_, extra) => {
    const context = {
      skip: () => {
        throw skipError;
      },
    } as unknown as TestContext;
    const source = `tests: [{ name: t, runner: ./m.ts#skipping, ${extra} }]`;

    await expect(run(source, context)).rejects.toBe(skipError);
  });

  it("fails on a throwing cleanup and still runs the other cleanups", async (context) => {
    log.length = 0;
    const source = "tests: [{ name: t, runner: ./m.ts#throwingCleanup }]";

    await expect(run(source, context)).rejects.toThrow("cleanup failed");
    expect(log).toEqual(["first"]);
  });

  it("fails when a factory returns something not disposable", async (context) => {
    const source = `
call: ./m.ts#id
fixtures:
  plain: !factory { call: ./m.ts#notDisposable }
tests: [{ name: t, args: [!fixture plain] }]
`;

    await expect(run(source, context)).rejects.toThrow(
      "./m.ts#notDisposable returned neither a Disposable nor an AsyncDisposable",
    );
  });

  describe("with fails", () => {
    it("passes when a verifier fails", async (context) => {
      const source = `
call: ./m.ts#add
tests: [{ name: t, fails: true, args: [1, 2], verify: [{ equal: 4 }] }]
`;

      await expect(run(source, context)).resolves.toBeUndefined();
    });

    it("passes when the run throws unexpectedly", async (context) => {
      const source = `
call: ./m.ts#add
tests: [{ name: t, fails: true, args: [1, 2], verify: [{ throws: true }] }]
`;

      await expect(run(source, context)).resolves.toBeUndefined();
    });

    it("fails when the test passes", async (context) => {
      const source = `
call: ./m.ts#add
tests: [{ name: t, fails: true, args: [1, 2], verify: [{ equal: 3 }] }]
`;

      await expect(run(source, context)).rejects.toThrow(
        "expected this test to fail, but it passed",
      );
    });

    it("fails when its inputs can't be evaluated", async (context) => {
      const source = `
call: ./m.ts#add
tests: [{ name: t, fails: true, args: [!fixture typo, 1] }]
`;

      await expect(run(source, context)).rejects.toThrow(
        "no fixture named typo",
      );
    });

    it("fails when a cleanup throws", async (context) => {
      const source = `
tests:
  - { name: t, fails: true, runner: ./m.ts#throwingCleanup, verify: [{ equal: 1 }] }
`;

      await expect(run(source, context)).rejects.toThrow("cleanup failed");
    });
  });
});
