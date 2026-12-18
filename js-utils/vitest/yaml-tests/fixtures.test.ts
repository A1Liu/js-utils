import { describe, expect, it } from "vitest";
import { deref, staticValue, type Expr, type ExprFactory } from "./expr.js";
import { parseYamlTests, YamlTestsError, type ParsedTest } from "./parse.js";
import { evaluate } from "./runtime.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

const argsOf = ({ runner }: ParsedTest): Array<Expr> => {
  const args = runner.kind === "call" && deref(runner.args);
  if (!args || args.kind !== "array") throw new Error("expected args");
  return args.items;
};

const noFactories = () => {
  throw new Error("unexpected factory");
};

describe("fixtures", () => {
  it("replaces references in args, params and expectations", () => {
    const { tests } = parse(`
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

    const expected = tests[0].verify.map(
      (verifier) =>
        verifier.kind !== "throws" &&
        verifier.expected &&
        staticValue(verifier.expected),
    );
    const runner = tests[1].runner;

    expect(argsOf(tests[0]).map(staticValue)).toEqual([{ name: "a" }, 2]);
    expect(expected).toEqual([{ name: "a" }, { users: [{ name: "a" }] }]);
    expect(runner.kind === "runner" && staticValue(runner.params!)).toEqual({
      name: "a",
    });
  });

  it("shares one expression that evaluates to a copy per reference", async () => {
    const { tests } = parse(`
call: ./m.ts
fixtures:
  list: [1]
tests:
  - name: a
    args: [!fixture list, !fixture list]
  - name: b
    args: [!fixture list]
`);
    const [first, second] = tests.map(argsOf);
    const [a, b] = (await evaluate(
      { kind: "array", items: first, location: tests[0].location },
      noFactories,
    )) as Array<unknown>;

    expect(deref(first[0])).toBe(deref(first[1]));
    expect(deref(first[0])).toBe(deref(second[0]));
    expect(a).toEqual([1]);
    expect(a).not.toBe(b);
  });

  it("resolves fixtures that reference other fixtures", () => {
    const { tests } = parse(`
call: ./m.ts
fixtures:
  team: { lead: !fixture user }
  user: { name: a }
tests:
  - name: a
    args: [!fixture team]
`);

    expect(argsOf(tests[0]).map(staticValue)).toEqual([
      { lead: { name: "a" } },
    ]);
  });

  it("merges fixtures into maps inside expressions", () => {
    const { tests } = parse(`
call: ./m.ts
fixtures:
  base: { a: 1, b: 1 }
tests:
  - name: a
    args: [{ <<: !fixture base, b: 2 }]
`);

    expect(argsOf(tests[0]).map(staticValue)).toEqual([{ a: 1, b: 2 }]);
  });

  it("turns a !factory into one call shared by every reference", () => {
    const { tests, modules } = parse(`
call: ./m.ts
fixtures:
  name: main
  db: !factory
    call: ./db.ts#open
    args: [!fixture name]
tests:
  - name: a
    args: [!fixture db, { db: !fixture db }]
  - name: b
    args: [!fixture db]
`);
    const [first, second] = tests.map(argsOf);
    const factory = deref(first[0]) as ExprFactory;

    expect(factory).toMatchObject({
      kind: "factory",
      func: { module: "./db.ts", export: "open" },
      location: { line: 6, column: 5 },
    });
    expect(staticValue(factory.args)).toEqual(["main"]);
    expect(staticValue(first[1])).toEqual({ db: factory });
    expect(deref(second[0])).toBe(factory);
    expect(modules).toEqual(["./db.ts", "./m.ts"]);
  });

  it("passes factories to factories", () => {
    const { tests } = parse(`
call: ./m.ts
fixtures:
  conn: !factory { call: ./db.ts#connect }
  db: !factory
    call: ./db.ts#open
    args: [!fixture conn, !factory { call: ./db.ts#log }]
tests:
  - name: a
    args: [!fixture db]
`);
    const db = deref(argsOf(tests[0])[0]) as ExprFactory;
    const [conn, log] = db.args.items.map(deref);

    expect(conn).toMatchObject({
      kind: "factory",
      func: { export: "connect" },
    });
    expect(staticValue((conn as ExprFactory).args)).toEqual([]);
    expect(log).toMatchObject({ kind: "factory", func: { export: "log" } });
  });

  it.each([
    [
      "an unknown fixture",
      "call: ./m.ts\ntests:\n  - name: a\n    args: [!fixture nope]",
      /x\.test\.yaml:4:21: no fixture named nope/,
    ],
    [
      "a cycle",
      "call: ./m.ts\nfixtures:\n  a: !fixture b\n  b: !fixture a\ntests: [{ name: t, args: [!fixture a] }]",
      /cycle: a -> b -> a/,
    ],
    [
      "a reference that isn't a name",
      "call: ./m.ts\ntests: [{ name: t, args: [!fixture { a: 1 }] }]",
      /!fixture takes a fixture name/,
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
