import { describe, expect, it, type TestContext } from "vitest";
import { parseYamlTests } from "./parse.js";
import { runTest } from "./runtime.js";
import type { Runner } from "./types.js";

const log: Array<string> = [];

const throwingCleanup: Runner = ({ onCleanup }) => {
  onCleanup(() => log.push("first"));
  onCleanup(() => {
    throw new Error("cleanup failed");
  });
  return { run: () => undefined };
};

class Doubler {
  run(value: number) {
    return value * 2;
  }
}

const modules = {
  "./m.ts": {
    add: (a: number, b: number) => a + b,
    id: (value: unknown) => value,
    throwingCleanup,
    Doubler,
    notARunner: () => ({}),
    notDisposable: () => ({}),
  },
};

/** Runs the first test in `source` inside the current vitest test. */
const run = (source: string, context: TestContext) => {
  const { fixtures, tests } = parseYamlTests(source, "x.test.yaml");
  return runTest("x.test.yaml", tests[0], fixtures, modules, context);
};

describe("runTest", () => {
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

  it("constructs a class runner and spreads args into run", async (context) => {
    const source = `
runner: ./m.ts#Doubler
tests: [{ name: t, args: [2], verify: [{ equal: 4 }] }]
`;

    await expect(run(source, context)).resolves.toBeUndefined();
  });

  it("fails when a runner makes nothing with a run method", async (context) => {
    const source = "tests: [{ name: t, runner: ./m.ts#notARunner }]";

    await expect(run(source, context)).rejects.toThrow(
      "./m.ts#notARunner made nothing with a run method",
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
