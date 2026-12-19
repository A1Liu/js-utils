import { describe, expect, it } from "vitest";
import {
  parseRef,
  parseYamlTests,
  YamlTestsError,
  type ParsedTest,
} from "./parse.js";
import { evaluate } from "./runtime.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

const inputOf = async ({ runner }: ParsedTest): Promise<unknown> => {
  const env = {
    file: "x.test.yaml",
    fixtures: new Map(),
    factory: () => Promise.reject(new Error("unexpected factory")),
  };
  return evaluate(runner.args, env);
};

describe("parseYamlTests", () => {
  it("lists each module once, in first-use order", async () => {
    const { modules, tests } = parse(`
call: ./a.ts#f
tests:
  - name: one
    verify:
      - verifier: ./b.ts
  - name: two
    call: ./a.ts#g
`);

    expect(modules).toEqual(["./a.ts", "./b.ts"]);
    expect(tests[1].runner).toMatchObject({
      kind: "call",
      ref: { module: "./a.ts", export: "g" },
    });
    expect(await inputOf(tests[1])).toEqual([]);
    expect(tests[0].verify).toMatchObject([
      {
        kind: "custom",
        ref: { module: "./b.ts", export: "default" },
        expected: undefined,
      },
    ]);
  });

  it("lets a test's call override the file's runner", () => {
    const { tests } = parse(`
runner: ./h.ts#Run
args: [{ a: 1 }]
tests:
  - name: uses the runner
  - name: uses the call
    call: ./m.ts#f
    args: [1]
`);

    expect(tests.map((test) => test.runner.kind)).toEqual(["runner", "call"]);
  });

  it("locates tests and verifiers, through aliases", () => {
    const { tests } = parse(`
call: ./m.ts
tests:
  - name: a
    verify: &shared
      - equal: 1
      - throws: true
  - name: b
    verify: *shared
`);

    expect(tests[0].location).toEqual({ line: 4, column: 5 });
    expect(tests[0].verify.map((verifier) => verifier.location)).toEqual([
      { line: 6, column: 9 },
      { line: 7, column: 9 },
    ]);
    expect(tests[1].verify[1].location).toEqual({ line: 7, column: 9 });
  });

  it("locates an expression reached through an alias at the alias", () => {
    const { tests } = parse(`
call: ./m.ts
tests:
  - name: a
    args: &args [1]
  - name: b
    args: *args
`);

    expect(
      tests.map(({ runner }) => runner.kind === "call" && runner.args.location),
    ).toEqual([
      { line: 5, column: 17 },
      { line: 7, column: 11 },
    ]);
  });

  it("locates merged-in verifiers where they're written", () => {
    const { tests } = parse(`
call: ./m.ts
tests:
  - name: a
    <<: { verify: [{ equal: 1 }] }
`);

    expect(tests[0].verify[0].location).toEqual({ line: 5, column: 20 });
  });

  it("gives a runner the test's args, or else the file's", async () => {
    const { tests } = parse(`
runner: ./h.ts
args: [1]
tests:
  - name: own
    args: [2]
  - name: inherited
`);

    expect(tests.map((test) => test.runner.kind)).toEqual(["runner", "runner"]);
    expect(await inputOf(tests[0])).toEqual([2]);
    expect(await inputOf(tests[1])).toEqual([1]);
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

  it.each([
    ["malformed YAML", "tests: [", /x\.test\.yaml/],
    [
      "an empty verifier",
      "call: ./m.ts\ntests: [{ name: a, verify: [{}] }]",
      /a verifier is one of/,
    ],
    ["no tests", "call: ./m.ts\ntests: []", /tests/],
    [
      "no runner or call",
      "tests: [{ name: a }]",
      /neither a runner nor a call/,
    ],
    [
      "both runner and call",
      "runner: ./h.ts\ncall: ./m.ts\ntests: [{ name: a }]",
      /both runner and call/,
    ],
    [
      "two modes",
      "call: ./m.ts\ntests: [{ name: a, skip: true, fails: true }]",
      /more than one/,
    ],
    [
      "a number in env",
      "call: ./m.ts\nenv: { A: 1.10 }\ntests: [{ name: a }]",
      /quote it/,
    ],
    [
      "an extra key on a verifier",
      "call: ./m.ts\ntests: [{ name: a, verify: [{ equal: 1, extra: 2 }] }]",
      /a verifier is one of/,
    ],
    [
      "tests that aren't a list",
      "call: ./m.ts\ntests: { name: a }",
      /x\.test\.yaml:2:8: tests must be a list/,
    ],
  ])("rejects %s", (_, source, message) => {
    expect(() => parse(source)).toThrow(YamlTestsError);
    expect(() => parse(source)).toThrow(message);
  });
});
