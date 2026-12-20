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

  it.each([
    [
      "args that aren't a list",
      `
tests:
  - name: t
    steps:
      - call: ./m.ts#add
        args:
          a: 1
`,
      "args must be a list",
      "x.test.yaml:7:11",
    ],
    [
      "args from a missing key, over default args",
      `
defaults: { call: ./m.ts#add, args: [1, 2] }
tests:
  - name: t
    steps:
      - { id: s, call: ./m.ts#id, args: [{ list: [1] }] }
      - { args: !from s.lst }
`,
      "args must be a list",
      "x.test.yaml:7:23",
    ],
    [
      "default args that aren't a list",
      `
defaults: { call: ./m.ts#add, args: 5 }
tests: [{ name: t, steps: [{ expect: { equal: 0 } }] }]
`,
      "args must be a list",
      "x.test.yaml:2:37",
    ],
    [
      "default params that aren't a map",
      `
defaults: { call: ./m.ts#capture, params: [1, 2] }
tests: [{ name: t, steps: [{ expect: { equal: {} } }] }]
`,
      "params must be a map",
      "x.test.yaml:2:43",
    ],
    [
      "a default param for a function",
      `
defaults: { params: { a: 1 } }
tests: [{ name: t, steps: [{ call: ./m.ts#add, args: [1, 2] }] }]
`,
      "./m.ts#add is a function, so it takes args, not a",
      "x.test.yaml:2:26",
    ],
  ])("fails on %s, where it's written", async (_, source, message, at) => {
    const error = await run(source).catch((error: Error) => error);

    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(message);
    expect((error as Error).stack).toContain(at);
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
    ["a step", "{ call: ./m.ts#skipping }"],
    [
      "a step expecting a throw",
      "{ call: ./m.ts#skipping, expect: { throws: true } }",
    ],
    [
      "a todo step",
      "{ call: ./m.ts#skipping, expect: { todo: true, equal: 1 } }",
    ],
    [
      "a todo step expecting a throw",
      "{ call: ./m.ts#skipping, expect: { todo: true, throws: true } }",
    ],
    [
      "a todo step expecting to pass",
      "{ call: ./m.ts#skipping, expect: { todo: true, passes: true } }",
    ],
  ])("skips the test from %s, after cleanups", async (_, step) => {
    const context = skippable();
    const source = `
fixtures:
  db: !factory { call: ./m.ts#open, args: [db] }
tests:
  - name: t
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

  it.each([
    [
      "params for a function",
      "call: ./m.ts#add, params: { a: 1 }",
      "./m.ts#add is a function, so it takes args",
    ],
    [
      "args that aren't a list",
      "call: ./m.ts#add, args: 1",
      "args must be a list",
    ],
    [
      "an export that can't run",
      "call: ./m.ts#notAStep",
      "./m.ts#notAStep is neither a function nor an object with a run method",
    ],
    [
      "no call and no default",
      "args: []",
      "this step has no call, and there's no default",
    ],
    [
      "args that can't be evaluated",
      "call: ./m.ts#add, args: [!fixture typo, 1]",
      "no fixture named typo",
    ],
  ])("fails on %s, even in a todo step", async (_, step, message) => {
    const source = `
tests:
  - name: t
    steps: [{ ${step}, expect: { todo: true, equal: 1 } }]
`;

    await expect(run(source)).rejects.toThrow(message);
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

  describe("with lazy steps", () => {
    it("runs one once, when a step first uses it", async () => {
      await run(`
lazy:
  logged: { call: ./m.ts#record, args: [lazy] }
tests:
  - name: t
    steps:
      - { call: ./m.ts#record, args: [first] }
      - { call: ./m.ts#id, args: [!from logged], expect: { equal: 2 } }
      - { call: ./m.ts#id, args: [!from logged], expect: { equal: 2 } }
`);

      expect(log).toEqual(["first", "lazy"]);
    });

    it("runs none that no step needs", async () => {
      await run(`
lazy:
  logged: { call: ./m.ts#record, args: [lazy] }
tests: [{ name: t, steps: [{ call: ./m.ts#record, args: [first] }] }]
`);

      expect(log).toEqual(["first"]);
    });

    it("gives one the outputs of those above it", async () => {
      const source = `
lazy:
  a: { call: ./m.ts#id, args: [{ x: 1 }] }
  b: { call: ./m.ts#id, args: [!from a.x] }
tests:
  - name: t
    steps: [{ call: ./m.ts#id, args: [!from b], expect: { equal: 1 } }]
`;

      await expect(run(source)).resolves.toBeUndefined();
    });

    it("gives one its call's defaults", async () => {
      const source = `
lazy:
  captured: { call: ./m.ts#capture }
defaults:
  calls: { ./m.ts#capture: { params: { db: 1 } } }
tests:
  - name: t
    steps:
      - call: ./m.ts#id
        args: [!from captured]
        expect: { equal: { db: 1 } }
`;

      await expect(run(source)).resolves.toBeUndefined();
    });

    it("disposes its output with the test's, last first", async () => {
      await run(`
lazy:
  opened: { call: ./m.ts#open, args: [lazy] }
tests:
  - name: t
    steps:
      - { call: ./m.ts#open, args: [step] }
      - { call: ./m.ts#id, args: [!from opened] }
`);

      expect(log).toEqual(["dispose lazy", "dispose step"]);
    });

    it("fails the test at the lazy step that throws", async () => {
      const source = `
lazy:
  bad: { call: ./m.ts#fail }
tests:
  - name: t
    steps: [{ call: ./m.ts#id, args: [!from bad] }]
`;
      const error = await run(source).catch((error: Error) => error);

      expect((error as Error).message).toBe("failed");
      expect((error as Error).stack).toContain("at bad (x.test.yaml:3:8)");
    });
  });

  describe("with todo", () => {
    it.each([
      [
        "a value differs",
        "call: ./m.ts#add, args: [1, 2]",
        "todo: true, equal: 4",
      ],
      [
        "a value doesn't match",
        "call: ./m.ts#id, args: [{ a: 1 }]",
        "todo: true, match: { a: 2 }",
      ],
      [
        "a call throws instead of returning",
        "call: ./m.ts#fail",
        "todo: true, equal: 1",
      ],
      ["a call still throws", "call: ./m.ts#fail", "todo: true, passes: true"],
      [
        "a call throws something else",
        "call: ./m.ts#fail",
        "todo: true, throws: { message: other }",
      ],
      [
        "a call doesn't throw yet",
        "call: ./m.ts#add, args: [1, 2]",
        "todo: true, throws: true",
      ],
      [
        "a call doesn't throw the message yet",
        "call: ./m.ts#add, args: [1, 2]",
        "todo: true, throws: failed",
      ],
    ])("passes and runs later steps when %s", async (_, call, expectation) => {
      const source = `
tests:
  - name: t
    steps:
      - { ${call}, expect: { ${expectation} } }
      - { call: ./m.ts#record, args: [after] }
`;

      await expect(run(source)).resolves.toBeUndefined();
      expect(log).toEqual(["after"]);
    });

    it("annotates the test with what didn't hold", async () => {
      const context = skippable();
      const source = `
tests:
  - name: t
    steps:
      - call: ./m.ts#add
        args: [1, 2]
        expect: { todo: true, equal: 4 }
`;

      await run(source, context);
      expect(context.annotate).toHaveBeenCalledWith(
        "7:25: expected 3 to deeply equal 4",
        "todo",
      );
    });

    it.each([
      [
        "a value",
        "call: ./m.ts#add, args: [1, 2]",
        "{ todo: true, equal: 3 }",
        "x.test.yaml:6:59",
      ],
      [
        "a pass",
        "call: ./m.ts#add, args: [1, 2]",
        "{ todo: true, passes: true }",
        "x.test.yaml:6:59",
      ],
      [
        "a throw",
        "call: ./m.ts#fail",
        "{ todo: true, throws: failed }",
        "x.test.yaml:6:46",
      ],
    ])("fails at todo when %s holds", async (_, call, expectation, at) => {
      const source = `
tests:
  - name: t
    steps:
      - { call: ./m.ts#record, args: [before] }
      - { ${call}, expect: ${expectation} }
      - { call: ./m.ts#record, args: [after] }
`;
      const error = await run(source).catch((error: Error) => error);

      expect((error as Error).message).toBe(
        "this expectation holds now, so remove todo",
      );
      expect((error as Error).stack).toContain(at);
      expect(log).toEqual(["before"]);
    });

    it.each([
      [
        "threw",
        "call: ./m.ts#fail",
        "todo: true, equal: 1",
        "s has no output: it threw, and its expect is todo",
      ],
      [
        "returned",
        "call: ./m.ts#add, args: [1, 2]",
        "todo: true, throws: true",
        "s has no output: it didn't throw, and its expect is todo",
      ],
      [
        "threw, expected to pass,",
        "call: ./m.ts#fail",
        "todo: true, passes: true",
        "s has no output: it threw, and its expect is todo",
      ],
    ])(
      "fails at a reference to a todo step that %s instead",
      async (_, call, expectation, message) => {
        const source = `
tests:
  - name: t
    steps:
      - { id: s, ${call}, expect: { ${expectation} } }
      - { call: ./m.ts#id, args: [!from s] }
`;
        const error = await run(source).catch((error: Error) => error);

        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).message).toBe(message);
        expect((error as Error).stack).toContain("x.test.yaml:6:41");
      },
    );

    it("fails on a later step that fails", async () => {
      const source = `
tests:
  - name: t
    steps:
      - { call: ./m.ts#add, args: [1, 2], expect: { todo: true, equal: 4 } }
      - { call: ./m.ts#fail }
`;

      await expect(run(source)).rejects.toThrow("failed");
    });

    it("fails when a cleanup throws", async () => {
      const source = `
fixtures:
  bad: !factory { call: ./m.ts#open, args: [bad] }
tests:
  - name: t
    steps:
      - call: ./m.ts#id
        args: [!fixture bad]
        expect: { todo: true, equal: 1 }
`;

      await expect(run(source)).rejects.toThrow("cleanup failed");
    });
  });
});
