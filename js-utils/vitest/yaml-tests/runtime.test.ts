import { beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { parseYamlTests } from "./parse.js";
import { runTest } from "./runtime.js";
import { skip } from "./skip.js";

const log: Array<string> = [];

const modules = {
  "./m.ts": {
    add: (a: number, b: number) => a + b,
    id: (value: unknown) => value,
    nothing: () => null,
    fail: () => {
      throw new Error("failed");
    },
    skip: () => skip("no database"),
    record: (entry: string) => {
      log.push(entry);
      return entry;
    },
    open: (name: string) => {
      log.push(`open ${name}`);
      return { name, [Symbol.dispose]: () => log.push(`dispose ${name}`) };
    },
    close: (output: { name: string }) => {
      if (output.name === "bad") throw new Error("cleanup failed");
      log.push(`close ${output.name}`);
    },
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

  it("calls each fixture once, on first use, and cleans up in reverse", async () => {
    await run(`
fixtures:
  a: { call: ./m.ts#open, args: [a] }
  b: { call: ./m.ts#open, args: [b], cleanup: ./m.ts#close }
  unused: { call: ./m.ts#fail }
tests:
  - name: t
    steps:
      - { call: ./m.ts#record, args: [first] }
      - { call: ./m.ts#id, args: [!fixture b] }
      - { call: ./m.ts#id, args: [[!fixture a, !fixture b]] }
`);

    expect(log).toEqual(["first", "open b", "open a", "dispose a", "close b"]);
  });

  it("passes on a fixture that makes null", async () => {
    const source = `
fixtures: { none: { call: ./m.ts#nothing } }
tests:
  - { name: t, steps: [{ call: ./m.ts#id, args: [!fixture none], expect: { equal: null } }] }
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

  it.each([
    ["a step", "", "{ call: ./m.ts#skip }"],
    [
      "a step expecting a throw",
      "",
      "{ call: ./m.ts#skip, expect: { throws: true } }",
    ],
    ["a step in a failing test", "fails: true", "{ call: ./m.ts#skip }"],
    ["a fixture", "", "{ call: ./m.ts#id, args: [!fixture s] }"],
  ])("skips the test from %s, after cleanups", async (_, mode, step) => {
    const context = skippable();
    const source = `
fixtures:
  db: { call: ./m.ts#open, args: [db] }
  s: { call: ./m.ts#skip }
tests:
  - name: t
    ${mode}
    steps: [{ call: ./m.ts#id, args: [!fixture db] }, ${step}]
`;

    await expect(run(source, context)).rejects.toBe(skipped);
    expect(context.skip).toHaveBeenCalledWith("no database");
    expect(log).toEqual(["open db", "dispose db"]);
  });

  it("fails on a throwing cleanup and still runs the other cleanups", async () => {
    const source = `
fixtures:
  good: { call: ./m.ts#open, args: [good], cleanup: ./m.ts#close }
  bad: { call: ./m.ts#open, args: [bad], cleanup: ./m.ts#close }
tests:
  - { name: t, steps: [{ call: ./m.ts#id, args: [[!fixture good, !fixture bad]] }] }
`;

    await expect(run(source)).rejects.toThrow("cleanup failed");
    expect(log).toEqual(["open good", "open bad", "close good"]);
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
    ])("passes when %s", async (_, step) => {
      const source = `tests: [{ name: t, fails: true, steps: [${step}] }]`;

      await expect(run(source)).resolves.toBeUndefined();
    });

    it("fails when every step passes", async () => {
      const source = `
tests: [{ name: t, fails: true, steps: [{ call: ./m.ts#add, args: [1, 2], expect: { equal: 3 } }] }]
`;

      await expect(run(source)).rejects.toThrow(
        "expected this test to fail, but it passed",
      );
    });

    it("fails when a fixture's call throws", async () => {
      const source = `
fixtures: { broken: { call: ./m.ts#fail } }
tests: [{ name: t, fails: true, steps: [{ call: ./m.ts#id, args: [!fixture broken] }] }]
`;

      await expect(run(source)).rejects.toThrow("failed");
    });

    it("fails when a cleanup throws", async () => {
      const source = `
fixtures: { bad: { call: ./m.ts#open, args: [bad], cleanup: ./m.ts#close } }
tests:
  - { name: t, fails: true, steps: [{ call: ./m.ts#id, args: [!fixture bad], expect: { equal: 1 } }] }
`;

      await expect(run(source)).rejects.toThrow("cleanup failed");
    });
  });
});
