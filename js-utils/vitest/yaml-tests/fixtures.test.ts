import { describe, expect, it } from "vitest";
import type { Expr, ExprFactory } from "./expr.js";
import { parseYamlTests, YamlTestsError, type ParsedTest } from "./parse.js";
import { evaluate, type Env } from "./runtime.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

/** Parses `source` to evaluate with its fixtures; a factory stands in for its instance. */
const load = (source: string) => {
  const parsed = parse(source);
  const env: Env = {
    file: "x.test.yaml",
    fixtures: parsed.fixtures,
    factory: async (expr) => expr,
  };
  const value = (expr: Expr, inFixture = false) =>
    evaluate(expr, env, inFixture);
  return { ...parsed, value };
};

const argsOf = ({ runner }: ParsedTest): Expr => {
  if (runner.kind !== "call") throw new Error("expected a call");
  return runner.args;
};

describe("fixtures", () => {
  it("resolves references in args, params and expectations", async () => {
    const { tests, value } = load(`
call: ./m.ts
fixtures:
  user: { name: a }
  count: 2
tests:
  - name: call
    args: [!fixture user, !fixture count]
    verify:
      - equal: !fixture user
      - verifier: ./v.ts
        expected: { users: [!fixture user] }
  - name: runner
    runner: ./h.ts
    params: !fixture user
`);
    const expected = [];
    for (const verifier of tests[0].verify) {
      if (verifier.kind !== "throws") {
        expected.push(await value(verifier.expected!));
      }
    }
    const { runner } = tests[1];

    expect(await value(argsOf(tests[0]))).toEqual([{ name: "a" }, 2]);
    expect(expected).toEqual([{ name: "a" }, { users: [{ name: "a" }] }]);
    expect(runner.kind === "runner" && (await value(runner.params!))).toEqual({
      name: "a",
    });
  });

  it("evaluates each reference to its own copy", async () => {
    const { tests, value } = load(`
call: ./m.ts
fixtures:
  list: [1]
tests:
  - name: a
    args: [!fixture list, !fixture list]
`);
    const [a, b] = (await value(argsOf(tests[0]))) as Array<unknown>;

    expect(a).toEqual([1]);
    expect(a).not.toBe(b);
  });

  it.each([
    [
      "an unknown fixture",
      "call: ./m.ts\ntests:\n  - name: a\n    args: [!fixture nope]",
      "no fixture named nope",
      "x.test.yaml:4:21",
    ],
    [
      "a fixture that uses another",
      "call: ./m.ts\nfixtures:\n  user: { name: a }\n  team: { lead: !fixture user }\ntests: [{ name: t, args: [!fixture team] }]",
      "a fixture can't use other fixtures",
      "x.test.yaml:4:26",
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
call: ./m.ts
fixtures:
  used: 1
  broken: { lead: !fixture used }
tests:
  - name: a
    args: [!fixture used]
`);

    expect(await value(argsOf(tests[0]))).toEqual([1]);
  });

  it("shares one factory between references", async () => {
    const { tests, modules, value } = load(`
call: ./m.ts
fixtures:
  db: !factory
    call: ./db.ts#open
    args: [main]
tests:
  - name: a
    args: [!fixture db, { db: !fixture db }]
`);
    const [factory, nested] = (await value(argsOf(tests[0]))) as [
      ExprFactory,
      { db: unknown },
    ];

    expect(factory).toMatchObject({
      kind: "factory",
      func: { module: "./db.ts", export: "open" },
      location: { line: 5, column: 5 },
    });
    expect(nested.db).toBe(factory);
    expect(await value(factory.args, true)).toEqual(["main"]);
    expect(modules).toEqual(["./db.ts", "./m.ts"]);
  });

  it("passes factories written inline to factories", async () => {
    const { tests, value } = load(`
call: ./m.ts
fixtures:
  db: !factory
    call: ./db.ts#open
    args: [!factory { call: ./db.ts#connect }]
tests:
  - name: a
    args: [!fixture db]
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
call: ./m.ts
fixtures:
  db: !factory
    <<: { call: ./db.ts#open }
    args: [main]
tests:
  - name: a
    args: [!fixture db]
`);
    const [db] = (await value(argsOf(tests[0]))) as [ExprFactory];

    expect(db.func).toEqual({ module: "./db.ts", export: "open" });
  });

  it.each([
    [
      "a reference that isn't a name",
      "call: ./m.ts\ntests: [{ name: t, args: [!fixture { a: 1 }] }]",
      /!fixture takes a fixture name/,
    ],
    [
      "a fixture merged with <<",
      "call: ./m.ts\nfixtures:\n  base: { a: 1 }\ntests: [{ name: t, args: [{ <<: !fixture base }] }]",
      /a merge takes maps/,
    ],
    [
      "a factory outside fixtures",
      "call: ./m.ts\ntests: [{ name: t, args: [!factory { call: ./f.ts }] }]",
      /!factory only works inside fixtures/,
    ],
    [
      "a factory without a call",
      "call: ./m.ts\nfixtures:\n  f: !factory { args: [] }\ntests: [{ name: t, args: [!fixture f] }]",
      /x\.test\.yaml:3:15: !factory needs call: path#export/,
    ],
    [
      "a factory with an unknown key",
      "call: ./m.ts\nfixtures:\n  f: !factory { call: ./f.ts, params: 1 }\ntests: [{ name: t, args: [!fixture f] }]",
      /!factory takes only call and args/,
    ],
    [
      "a fixture as a whole verifier",
      "call: ./m.ts\nfixtures:\n  check: { equal: 1 }\ntests: [{ name: a, verify: [!fixture check] }]",
      /x\.test\.yaml:4:38: !fixture only works in args, params, expectations and fixtures/,
    ],
    [
      "a fixture as a call",
      "fixtures:\n  fn: ./m.ts\ncall: !fixture fn\ntests: [{ name: a }]",
      /!fixture only works in/,
    ],
  ])("rejects %s", (_, source, message) => {
    expect(() => parse(source)).toThrow(YamlTestsError);
    expect(() => parse(source)).toThrow(message);
  });
});
