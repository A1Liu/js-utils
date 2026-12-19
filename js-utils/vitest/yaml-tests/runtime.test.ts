import { describe, expect, it } from "vitest";
import { parseYamlTests } from "./parse.js";
import { YamlTest } from "./runtime.js";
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
    id: (value: unknown) => value,
    throwingCleanup,
    Doubler,
    notARunner: () => ({}),
    notDisposable: () => ({}),
    open: (name: string) => ({
      [Symbol.dispose]: () => log.push(`closed ${name}`),
    }),
  },
};

/** The first test in `source`, to drive through its phases. */
const load = (source: string) => {
  const { fixtures, tests } = parseYamlTests(source, "x.test.yaml");
  return new YamlTest("x.test.yaml", tests[0], fixtures, modules);
};

describe("YamlTest", () => {
  it("runs a class runner with the test's args", async (context) => {
    const yamlTest = load(`
runner: ./m.ts#Doubler
tests: [{ name: t, args: [2], verify: [{ equal: 4 }] }]
`);

    await yamlTest.setup();
    await expect(yamlTest.execute(context)).resolves.toBeUndefined();
    await yamlTest.teardown();
  });

  it("fails to execute when a runner makes nothing with a run method", async (context) => {
    const yamlTest = load("tests: [{ name: t, runner: ./m.ts#notARunner }]");

    await yamlTest.setup();
    await expect(yamlTest.execute(context)).rejects.toThrow(
      "./m.ts#notARunner made nothing with a run method",
    );
  });

  it("fails in setup, outside the run, on a fixture that won't evaluate", async () => {
    const yamlTest = load(`
call: ./m.ts#id
tests: [{ name: t, fails: true, args: [!fixture typo] }]
`);

    await expect(yamlTest.setup()).rejects.toThrow("no fixture named typo");
  });

  it("fails in setup when a factory returns something not disposable", async () => {
    const yamlTest = load(`
call: ./m.ts#id
fixtures:
  plain: !factory { call: ./m.ts#notDisposable }
tests: [{ name: t, args: [!fixture plain] }]
`);

    await expect(yamlTest.setup()).rejects.toThrow(
      "./m.ts#notDisposable returned neither a Disposable nor an AsyncDisposable",
    );
  });

  it("disposes what setup made before it failed", async () => {
    log.length = 0;
    const yamlTest = load(`
call: ./m.ts#id
fixtures:
  a: !factory { call: ./m.ts#open, args: [a] }
tests: [{ name: t, args: [!fixture a, !fixture typo] }]
`);

    await expect(yamlTest.setup()).rejects.toThrow("no fixture named typo");
    await yamlTest.teardown();
    expect(log).toEqual(["closed a"]);
  });

  it("fails teardown on a throwing cleanup and still runs the others", async (context) => {
    log.length = 0;
    const yamlTest = load(
      "tests: [{ name: t, runner: ./m.ts#throwingCleanup }]",
    );

    await yamlTest.setup();
    await yamlTest.execute(context);
    await expect(yamlTest.teardown()).rejects.toThrow("cleanup failed");
    expect(log).toEqual(["first"]);
  });
});
