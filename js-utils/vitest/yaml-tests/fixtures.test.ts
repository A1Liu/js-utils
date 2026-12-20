import { describe, expect, it } from "vitest";
import type { Expr, ExprFactory, ExprMap } from "./expr.js";
import {
  parseYamlTests,
  YamlTestsError,
  type ParsedStep,
  type ParsedTest,
} from "./parse.js";
import { evaluate, type Env } from "./runtime.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

/** Parses `source` to evaluate with its fixtures; a factory stands in for its instance. */
const load = (source: string) => {
  const parsed = parse(source);
  const env: Env = {
    file: "x.test.yaml",
    fixtures: parsed.fixtures,
    factory: async (expr) => expr,
    outputs: new Map(),
    lazy: async (id) => {
      throw new Error(`no lazy step ${id}`);
    },
  };
  const value = (expr: Expr, inFixture = false) =>
    evaluate(expr, env, inFixture);
  return { ...parsed, value };
};

/** A step's `args`, which parse to its params' `args` entry. */
const argsIn = ({ params }: ParsedStep): Expr =>
  (params as ExprMap).entries.get("args")!;

const argsOf = ({ steps }: ParsedTest): Expr => argsIn(steps[0]);

describe("fixtures", () => {
  it("resolves references in args and expectations", async () => {
    const { tests, value } = load(`
fixtures:
  user: { name: a }
  count: 2
tests:
  - name: t
    steps:
      - call: ./m.ts
        args: [!fixture user, !fixture count]
        expect: { equal: !fixture user }
      - call: ./v.ts
        args: !fixture user
`);
    const [call, check] = tests[0].steps;

    expect(await value(argsIn(call))).toEqual([{ name: "a" }, 2]);
    expect(await value(call.expect!.equal!)).toEqual({ name: "a" });
    expect(await value(argsIn(check))).toEqual({ name: "a" });
  });

  it("evaluates each reference to its own copy", async () => {
    const { tests, value } = load(`
fixtures:
  list: [1]
tests:
  - name: a
    steps: [{ call: ./m.ts, args: [!fixture list, !fixture list] }]
`);
    const [a, b] = (await value(argsOf(tests[0]))) as Array<unknown>;

    expect(a).toEqual([1]);
    expect(a).not.toBe(b);
  });

  it.each([
    [
      "an unknown fixture",
      "tests:\n  - name: a\n    steps: [{ call: ./m.ts, args: [!fixture nope] }]",
      "no fixture named nope",
      "x.test.yaml:3:45",
    ],
    [
      "a fixture that uses another",
      "fixtures:\n  user: { name: a }\n  team: { lead: !fixture user }\ntests: [{ name: t, steps: [{ call: ./m.ts, args: [!fixture team] }] }]",
      "a fixture can't use other fixtures",
      "x.test.yaml:3:26",
    ],
  ])(
    "fails to evaluate %s, at the reference",
    async (_, source, message, at) => {
      const { tests, value } = load(source);
      const error = await value(argsOf(tests[0])).catch(
        (error: Error) => error,
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(message);
      expect((error as Error).stack).toContain(at);
    },
  );

  it("evaluates only the fixtures a test references", async () => {
    const { tests, value } = load(`
fixtures:
  used: 1
  broken: { lead: !fixture used }
tests:
  - name: a
    steps: [{ call: ./m.ts, args: [!fixture used] }]
`);

    expect(await value(argsOf(tests[0]))).toEqual([1]);
  });

  it("shares one factory between references", async () => {
    const { tests, modules, value } = load(`
fixtures:
  db: !factory
    call: ./db.ts#open
    args: [main]
tests:
  - name: a
    steps: [{ call: ./m.ts, args: [!fixture db, { db: !fixture db }] }]
`);
    const [factory, nested] = (await value(argsOf(tests[0]))) as [
      ExprFactory,
      { db: unknown },
    ];

    expect(factory).toMatchObject({
      kind: "factory",
      func: { module: "./db.ts", export: "open" },
      location: { line: 4, column: 5 },
    });
    expect(nested.db).toBe(factory);
    expect(await value(factory.args, true)).toEqual(["main"]);
    expect(modules).toEqual(["./db.ts", "./m.ts"]);
  });

  it("passes factories written inline to factories", async () => {
    const { tests, value } = load(`
fixtures:
  db: !factory
    call: ./db.ts#open
    args: [!factory { call: ./db.ts#connect }]
tests:
  - name: a
    steps: [{ call: ./m.ts, args: [!fixture db] }]
`);
    const [db] = (await value(argsOf(tests[0]))) as [ExprFactory];
    const [conn] = (await value(db.args, true)) as Array<ExprFactory>;

    expect(conn).toMatchObject({
      kind: "factory",
      func: { export: "connect" },
    });
  });

  it("applies merge keys inside a factory", async () => {
    const { tests, value } = load(`
fixtures:
  db: !factory
    <<: { call: ./db.ts#open }
    args: [main]
tests:
  - name: a
    steps: [{ call: ./m.ts, args: [!fixture db] }]
`);
    const [db] = (await value(argsOf(tests[0]))) as [ExprFactory];

    expect(db.func).toEqual({ module: "./db.ts", export: "open" });
  });

  it.each([
    [
      "a reference that isn't a name",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!fixture { a: 1 }] }] }]",
      /!fixture takes a fixture name/,
    ],
    [
      "a fixture merged with <<",
      "fixtures:\n  base: { a: 1 }\ntests: [{ name: t, steps: [{ call: ./m.ts, args: [{ <<: !fixture base }] }] }]",
      /a merge takes maps/,
    ],
    [
      "a factory outside fixtures",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!factory { call: ./f.ts }] }] }]",
      /!factory only works inside fixtures/,
    ],
    [
      "a factory without a call",
      "fixtures:\n  f: !factory { args: [] }\ntests: [{ name: t, steps: [{ call: ./m.ts, args: [!fixture f] }] }]",
      /x\.test\.yaml:2:15: !factory needs call/,
    ],
    [
      "a factory with an unknown key",
      "fixtures:\n  f: !factory { call: ./f.ts, params: 1 }\ntests: [{ name: t, steps: [{ call: ./m.ts, args: [!fixture f] }] }]",
      /x\.test\.yaml:2:39: !factory doesn't take params/,
    ],
    [
      "a fixture as a whole step",
      "fixtures:\n  check: { call: ./m.ts }\ntests: [{ name: a, steps: [!fixture check] }]",
      /x\.test\.yaml:3:37: !fixture only works in args, expectations and fixtures/,
    ],
    [
      "a fixture as a call",
      "fixtures:\n  fn: ./m.ts\ntests: [{ name: a, steps: [{ call: !fixture fn }] }]",
      /!fixture only works in/,
    ],
  ])("rejects %s", (_, source, message) => {
    expect(() => parse(source)).toThrow(YamlTestsError);
    expect(() => parse(source)).toThrow(message);
  });
});
