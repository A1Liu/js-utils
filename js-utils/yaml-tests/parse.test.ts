import { describe, expect, it } from "vitest";
import type { ExprMap } from "./expr.js";
import {
  parseRef,
  parseYamlTests,
  YamlTestsError,
  type ParsedTest,
} from "./parse.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

describe("parseYamlTests", () => {
  it("lists each module once, in first-use order", () => {
    const { modules, fixtures, tests } = parse(`
fixtures:
  db: !factory { call: ./db.ts#open }
tests:
  - name: one
    steps:
      - call: ./a.ts#f
      - call: ./b.ts
  - name: two
    steps: [{ call: ./a.ts#g }]
`);

    expect(modules).toEqual(["./db.ts", "./a.ts", "./b.ts"]);
    expect(fixtures.get("db")).toMatchObject({
      kind: "factory",
      func: { module: "./db.ts", export: "open" },
    });
    expect(tests[0].steps[1].call).toEqual({
      module: "./b.ts",
      export: "default",
    });
  });

  it("ignores keys it doesn't know at the top level and on tests", () => {
    const { tests } = parse(`
call: ./m.ts
tests:
  - name: t
    verify: []
    steps: [{ call: ./m.ts }]
`);

    expect(tests[0].steps).toHaveLength(1);
  });

  it("merges the file's env into each test's", () => {
    const { tests } = parse(`
env: { A: a, B: b }
tests:
  - name: t
    env: { B: ~ }
    steps: [{ call: ./m.ts }]
`);

    expect(tests[0].env).toEqual({ A: "a", B: null });
  });

  it("keeps defaults apart from steps, for the runtime to merge", () => {
    const { defaults, tests } = parse(`
defaults:
  call: ./m.ts#f
  params: { a: 1 }
tests:
  - name: t
    steps:
      - params: { b: 2 }
      - call: ./m.ts#g
        args: [1]
`);
    const [first, second] = tests[0].steps;

    expect(defaults).toMatchObject({
      call: { module: "./m.ts", export: "f" },
      params: { kind: "map" },
    });
    expect(first.call).toBeUndefined();
    expect([...(first.params as ExprMap).entries.keys()]).toEqual(["b"]);
    expect(second.call).toEqual({ module: "./m.ts", export: "g" });
    expect([...(second.params as ExprMap).entries.keys()]).toEqual(["args"]);
  });

  it("keys a call's defaults by module#export", () => {
    const { defaults } = parse(`
defaults:
  calls:
    ./m.ts: { args: [1] }
    ./m.ts#g: { params: { a: 1 } }
tests:
  - name: t
    steps: [{ call: ./m.ts#default }, { call: ./m.ts#g }]
`);

    expect([...defaults.calls.keys()]).toEqual(["./m.ts#default", "./m.ts#g"]);
    expect(defaults.calls.get("./m.ts#g")).toMatchObject({
      params: { kind: "map" },
    });
  });

  it("parses lazy steps in order, with what each needs", () => {
    const { lazy, tests } = parse(`
lazy:
  a: { call: ./m.ts#f }
  b: { call: ./m.ts#g, args: [!from a.x] }
defaults:
  calls: { ./m.ts#h: { params: { a: !from a } } }
tests:
  - name: t
    steps:
      - { call: ./m.ts#h }
      - { call: ./m.ts#g, args: [!from b] }
  - name: u
    steps: [{ call: ./m.ts#f }]
`);

    expect([...lazy.keys()]).toEqual(["a", "b"]);
    expect(lazy.get("b")).toMatchObject({ id: "b", needs: ["a"] });
    expect(tests.map(({ needs }) => needs)).toEqual([["a", "b"], []]);
  });

  it("parses expectations", () => {
    const { tests } = parse(`
tests:
  - name: t
    steps:
      - call: ./m.ts
        expect: { equal: null, match: { a: 1 } }
      - call: ./m.ts
        expect: { throws: { name: RangeError } }
`);
    const [values, throws] = tests[0].steps;

    expect(values.expect).toMatchObject({
      equal: { kind: "value", value: null },
      match: { kind: "map" },
      throws: undefined,
    });
    expect(throws.expect).toMatchObject({ throws: { name: "RangeError" } });
  });

  it("locates todo", () => {
    const { tests } = parse(`
tests:
  - name: t
    steps:
      - call: ./m.ts
        expect: { todo: true, equal: 1 }
      - call: ./m.ts
        expect: { todo: true, passes: true }
      - call: ./m.ts
        expect: { todo: false, equal: 1 }
      - call: ./m.ts
        expect: { todo: true, throws: true }
`);
    const [value, passes, done, eventually] = tests[0].steps;

    expect(value.expect?.todo).toEqual({ line: 6, column: 25 });
    expect(passes.expect).toMatchObject({
      passes: true,
      todo: { line: 8, column: 25 },
    });
    expect(done.expect?.todo).toBeUndefined();
    expect(eventually.expect).toMatchObject({
      throws: true,
      todo: { line: 12, column: 25 },
    });
  });

  it("locates tests and steps, through aliases", () => {
    const { tests } = parse(`
tests:
  - name: a
    steps: &shared
      - call: ./m.ts
      - call: ./m.ts
  - name: b
    steps: *shared
`);

    expect(tests[0].location).toEqual({ line: 3, column: 5 });
    expect(tests[0].steps.map((step) => step.location)).toEqual([
      { line: 5, column: 9 },
      { line: 6, column: 9 },
    ]);
    expect(tests[1].steps[1].location).toEqual({ line: 6, column: 9 });
  });

  it("locates an expression reached through an alias at the alias", () => {
    const { tests } = parse(`
tests:
  - name: a
    steps: [{ call: ./m.ts, args: &args [1] }]
  - name: b
    steps: [{ call: ./m.ts, args: *args }]
`);

    const argsOf = ({ steps }: ParsedTest) =>
      (steps[0].params as ExprMap).entries.get("args")!;

    expect(tests.map((test) => argsOf(test).location)).toEqual([
      { line: 4, column: 41 },
      { line: 6, column: 35 },
    ]);
  });

  it.each([
    ["./m.ts", { module: "./m.ts", export: "default" }],
    ["./m.ts#f", { module: "./m.ts", export: "f" }],
    ["#lib/h.ts", { module: "#lib/h.ts", export: "default" }],
    ["#lib/h.ts#f", { module: "#lib/h.ts", export: "f" }],
    ["./a#b/c.ts#f", { module: "./a#b/c.ts", export: "f" }],
    ["lodash#sum", { module: "lodash", export: "sum" }],
  ])("parses the ref %s", (text, expected) => {
    expect(parseRef(text)).toEqual(expected);
  });

  const step = "{ call: ./m.ts }";

  it.each([
    ["malformed YAML", "tests: [", /x\.test\.yaml/],
    ["no tests", "tests: []", /tests must not be empty/],
    ["a test without steps", "tests: [{ name: a }]", /a test needs steps/],
    ["empty steps", "tests: [{ name: a, steps: [] }]", /steps must not be/],
    [
      "a step with args and params",
      "tests: [{ name: a, steps: [{ call: ./m.ts, args: [], params: {} }] }]",
      /a step sets both args and params/,
    ],
    [
      "defaults with args and params",
      `defaults: { args: [], params: {} }\ntests: [{ name: a, steps: [${step}] }]`,
      /defaults sets both args and params/,
    ],
    [
      "a misspelled key in defaults",
      `defaults: { cals: {} }\ntests: [{ name: a, steps: [${step}] }]`,
      /defaults doesn't take cals/,
    ],
    [
      "a call's defaults that no step calls",
      `defaults: { calls: { ./m.ts#g: { args: [] } } }\ntests: [{ name: a, steps: [${step}] }]`,
      /x\.test\.yaml:1:32: no step calls \.\/m\.ts#g/,
    ],
    [
      "a call in a call's defaults",
      `defaults: { calls: { ./m.ts: { call: ./m.ts#g } } }\ntests: [{ name: a, steps: [${step}] }]`,
      /the defaults for \.\/m\.ts doesn't take call/,
    ],
    [
      "two defaults for one call",
      `defaults: { calls: { ./m.ts: {}, ./m.ts#default: {} } }\ntests: [{ name: a, steps: [${step}] }]`,
      /two defaults for \.\/m\.ts#default/,
    ],
    [
      "a step output in a call's defaults",
      `defaults: { calls: { ./m.ts: { params: { a: !from s } } } }\ntests: [{ name: a, steps: [${step}] }]`,
      /no lazy step has id s/,
    ],
    [
      "a step output in defaults",
      `defaults: { params: { a: !from s } }\ntests: [{ name: a, steps: [${step}] }]`,
      /!from doesn't work in the file's defaults/,
    ],
    [
      "a lazy step in the file's defaults",
      `lazy: { a: { call: ./m.ts } }\ndefaults: { params: { a: !from a } }\ntests: [{ name: a, steps: [${step}] }]`,
      /x\.test\.yaml:2:32: !from doesn't work in the file's defaults/,
    ],
    [
      "a lazy step below",
      `lazy: { a: { call: ./m.ts, args: [!from b] }, b: { call: ./m.ts } }\ntests: [{ name: a, steps: [${step}] }]`,
      /no lazy step above has id b/,
    ],
    [
      "a lazy step's own output",
      `lazy: { a: { call: ./m.ts, args: [!from a] } }\ntests: [{ name: a, steps: [${step}] }]`,
      /no lazy step above has id a/,
    ],
    [
      "a lazy step needing one below it through defaults",
      `lazy: { a: { call: ./m.ts }, b: { call: ./m.ts#g } }\ndefaults: { calls: { ./m.ts: { params: { b: !from b } } } }\ntests: [{ name: a, steps: [${step}] }]`,
      /lazy step a needs b through defaults, which isn't above it/,
    ],
    [
      "an expect on a lazy step",
      `lazy: { a: { call: ./m.ts, expect: { equal: 1 } } }\ntests: [{ name: a, steps: [${step}] }]`,
      /lazy step a doesn't take expect/,
    ],
    [
      "a lazy step id that isn't an identifier",
      `lazy: { a-b: { call: ./m.ts } }\ntests: [{ name: a, steps: [${step}] }]`,
      /a lazy step id is letters, digits and _/,
    ],
    [
      "a lazy step id the test's context has",
      `lazy: { skip: { call: ./m.ts } }\ntests: [{ name: a, steps: [${step}] }]`,
      /a lazy step id is letters, digits and _, and not one of task/,
    ],
    [
      "a step with a lazy step's id",
      `lazy: { s: { call: ./m.ts } }\ntests: [{ name: a, steps: [{ id: s, call: ./m.ts }] }]`,
      /a lazy step has id s too/,
    ],
    [
      "an empty expect",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: {} }] }]",
      /expect takes equal, match, throws and passes/,
    ],
    [
      "a misspelled expectation",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { equals: 1 } }] }]",
      /expect takes equal, match, throws and passes/,
    ],
    [
      "a throw and a value in one expect",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { throws: true, equal: 1 } }] }]",
      /both a throw and a value/,
    ],
    [
      "two modes",
      `tests: [{ name: a, skip: true, only: true, steps: [${step}] }]`,
      /more than one/,
    ],
    [
      "a number in env",
      `env: { A: 1.10 }\ntests: [{ name: a, steps: [${step}] }]`,
      /quote it/,
    ],
    [
      "tests that aren't a list",
      "tests: { name: a }",
      /x\.test\.yaml:1:8: tests must be a list/,
    ],
    [
      "a bad step id",
      "tests: [{ name: a, steps: [{ id: a.b, call: ./m.ts }] }]",
      /a step id is letters/,
    ],
    [
      "two steps with one id",
      "tests: [{ name: a, steps: [{ id: s, call: ./m.ts }, { id: s, call: ./m.ts }] }]",
      /two steps have id s/,
    ],
    [
      "an unknown step",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!from s] }] }]",
      /x\.test\.yaml:1:57: no earlier step or lazy step has id s/,
    ],
    [
      "a later step",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!from s] }, { id: s, call: ./m.ts }] }]",
      /no earlier step or lazy step has id s/,
    ],
    [
      "a step's own output",
      "tests: [{ name: t, steps: [{ id: s, call: ./m.ts, args: [!from s] }] }]",
      /no earlier step or lazy step has id s/,
    ],
    [
      "a step output in a fixture",
      `fixtures: { a: [!from s] }\ntests: [{ name: t, steps: [${step}] }]`,
      /!from doesn't work in fixtures/,
    ],
    [
      "a misspelled key on a step",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expcet: { equal: 1 } }] }]",
      /x\.test\.yaml:1:52: a step doesn't take expcet/,
    ],
    [
      "a test's key on a step",
      "tests: [{ name: a, steps: [{ call: ./m.ts, skip: true }] }]",
      /a step doesn't take skip/,
    ],
    [
      "todo without an expectation",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { todo: true } }] }]",
      /expect takes equal, match, throws and passes/,
    ],
    [
      "todo in throws",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { throws: { todo: true } } }] }]",
      /x\.test\.yaml:1:70: throws doesn't take todo/,
    ],
    [
      "passes with a value check",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { passes: true, equal: 1 } }] }]",
      /passes can't go with equal or match/,
    ],
    [
      "passes with throws",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { passes: true, throws: true } }] }]",
      /expect can't check both a throw and a value/,
    ],
    [
      "passes: false",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { passes: false } }] }]",
      /x\.test\.yaml:1:62: passes must be true; use throws for a step that fails/,
    ],
    [
      "a todo that isn't a boolean",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { todo: yes, equal: 1 } }] }]",
      /todo must be true or false/,
    ],
    [
      "a passes that isn't a boolean",
      "tests: [{ name: a, steps: [{ call: ./m.ts, expect: { passes: 1 } }] }]",
      /passes must be true or false/,
    ],
  ])("rejects %s", (_, source, message) => {
    expect(() => parse(source)).toThrow(YamlTestsError);
    expect(() => parse(source)).toThrow(message);
  });
});
