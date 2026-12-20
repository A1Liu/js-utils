import { describe, expect, it } from "vitest";
import { parseYamlTests, YamlTestsError } from "./parse.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

describe("parseYamlTests", () => {
  it("parses fixtures in order, with the ones each step uses", () => {
    const { fixtures, tests } = parse(`
fixtures:
  a: !call { call: ./m.ts#f }
  b: !call { call: ./m.ts#g, args: [!from a.x] }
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

    expect([...fixtures.keys()]).toEqual(["a", "b"]);
    expect(fixtures.get("b")).toMatchObject({
      kind: "call",
      step: { call: { module: "./m.ts", export: "g" }, uses: ["a"] },
    });
    expect(tests[0].steps.map(({ uses }) => uses)).toEqual([[], ["b"]]);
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
      `defaults: { tests: { args: [], params: {} } }\ntests: [{ name: a, steps: [${step}] }]`,
      /defaults.tests sets both args and params/,
    ],
    [
      "a call in defaults, outside tests",
      `defaults: { call: ./m.ts }\ntests: [{ name: a, steps: [${step}] }]`,
      /defaults doesn't take call/,
    ],
    [
      "a misspelled key in defaults.tests",
      `defaults: { tests: { cal: ./m.ts } }\ntests: [{ name: a, steps: [${step}] }]`,
      /defaults.tests doesn't take cal/,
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
      /no fixture has name s/,
    ],
    [
      "a step output in defaults",
      `defaults: { tests: { params: { a: !from s } } }\ntests: [{ name: a, steps: [${step}] }]`,
      /no fixture has name s/,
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
      /x\.test\.yaml:1:57: no earlier step or fixture has id s/,
    ],
    [
      "a later step",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!from s] }, { id: s, call: ./m.ts }] }]",
      /no earlier step or fixture has id s/,
    ],
    [
      "a step's own output",
      "tests: [{ name: t, steps: [{ id: s, call: ./m.ts, args: [!from s] }] }]",
      /no earlier step or fixture has id s/,
    ],
    [
      "a step output in a fixture",
      `fixtures: { a: [!from s] }\ntests: [{ name: t, steps: [${step}] }]`,
      /no fixture above has name/,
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
