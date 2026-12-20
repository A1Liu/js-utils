import { describe, expect, it } from "vitest";
import { parseYamlTests, YamlTestsError } from "./parse.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

const step = "{ call: ./m.ts }";

describe("fixtures", () => {
  it("parses a !call into its step", () => {
    const { fixtures, modules } = parse(`
fixtures:
  db: !call
    call: ./db.ts#open
    args: [main]
tests:
  - name: a
    steps: [{ call: ./m.ts, args: [!from db] }]
`);

    expect(fixtures.get("db")).toMatchObject({
      kind: "call",
      step: {
        call: { module: "./db.ts", export: "open" },
        params: { kind: "map" },
      },
      location: { line: 4, column: 5 },
    });
    expect(modules).toEqual(["./db.ts", "./m.ts"]);
  });

  it.each([
    [
      "a fixture below",
      `fixtures: { a: { b: !from b }, b: 1 }\ntests: [{ name: t, steps: [${step}] }]`,
      /x\.test\.yaml:1:27: no fixture above has name b/,
    ],
    [
      "a fixture's own value",
      `fixtures: { a: [!from a] }\ntests: [{ name: t, steps: [${step}] }]`,
      /no fixture above has name a/,
    ],
    [
      "a fixture below, through defaults.calls",
      `fixtures: { a: !call { call: ./m.ts }, b: 1 }\ndefaults: { calls: { ./m.ts: { params: { b: !from b } } } }\ntests: [{ name: t, steps: [${step}] }]`,
      /fixture a uses b through defaults.calls, which isn't above it/,
    ],
    [
      "a bad fixture name",
      `fixtures: { a.b: 1 }\ntests: [{ name: t, steps: [${step}] }]`,
      /a fixture name is letters, digits, _ and -/,
    ],
    [
      "a step with a fixture's name",
      `fixtures: { s: 1 }\ntests: [{ name: t, steps: [{ id: s, call: ./m.ts }] }]`,
      /a fixture has name s too/,
    ],
    [
      "a call outside fixtures",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!call { call: ./f.ts }] }] }]",
      /!call only works in fixtures/,
    ],
    [
      "a call without a call",
      `fixtures:\n  f: !call { args: [] }\ntests: [{ name: t, steps: [${step}] }]`,
      /x\.test\.yaml:2:12: !call needs call/,
    ],
    [
      "a call with an expect",
      `fixtures:\n  f: !call { call: ./f.ts, expect: { equal: 1 } }\ntests: [{ name: t, steps: [${step}] }]`,
      /!call doesn't take expect/,
    ],
    [
      "a call with args and params",
      `fixtures:\n  f: !call { call: ./f.ts, args: [], params: {} }\ntests: [{ name: t, steps: [${step}] }]`,
      /!call sets both args and params/,
    ],
    [
      "a fixture merged with <<",
      "fixtures:\n  base: { a: 1 }\ntests: [{ name: t, steps: [{ call: ./m.ts, args: [{ <<: !from base }] }] }]",
      /a merge takes maps/,
    ],
    [
      "a fixture as a whole step",
      "fixtures:\n  check: { call: ./m.ts }\ntests: [{ name: a, steps: [!from check] }]",
      /x\.test\.yaml:3:34: !from only works in args, expectations and fixtures/,
    ],
    [
      "a fixture as a call",
      "fixtures:\n  fn: ./m.ts\ntests: [{ name: a, steps: [{ call: !from fn }] }]",
      /!from only works in/,
    ],
    [
      "the old !fixture tag",
      `fixtures: { a: 1 }\ntests: [{ name: t, steps: [{ call: ./m.ts, args: [!fixture a] }] }]`,
      /x\.test\.yaml:2:\d+: unknown tag !fixture; YAML tests take !call and !from/,
    ],
    [
      "an override of no fixture",
      `tests: [{ name: t, overrides: { nope: 1 }, steps: [${step}] }]`,
      /no fixture has name nope/,
    ],
    [
      "an override using a fixture below the one it replaces",
      `fixtures: { a: 1, b: 2 }\ntests: [{ name: t, overrides: { a: !from b }, steps: [${step}] }]`,
      /no fixture above has name b/,
    ],
    [
      "an override using the fixture it replaces",
      `fixtures: { a: 1 }\ntests: [{ name: t, overrides: { a: [!from a] }, steps: [${step}] }]`,
      /no fixture above has name a/,
    ],
    [
      "an override using a step's output",
      `fixtures: { a: 1 }\ntests: [{ name: t, overrides: { a: !from s }, steps: [{ id: s, call: ./m.ts }] }]`,
      /no fixture above has name s/,
    ],
  ])("rejects %s", (_, source, message) => {
    expect(() => parse(source)).toThrow(YamlTestsError);
    expect(() => parse(source)).toThrow(message);
  });
});
