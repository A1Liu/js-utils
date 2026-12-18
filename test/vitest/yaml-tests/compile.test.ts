import { describe, expect, it } from "vitest";
import {
  compileYamlTests,
  parseRef,
  YamlTestsError,
} from "../../../src/vitest/yaml-tests/compile";

const compile = (source: string) => compileYamlTests(source, "x.test.yaml");

describe("compileYamlTests", () => {
  it("lists each module once, in first-use order", () => {
    const { modules, tests } = compile(`
call: ./a.ts#f
tests:
  - name: one
    verify:
      - verifier: ./b.ts
  - name: two
    call: ./a.ts#g
`);

    expect(modules).toEqual(["./a.ts", "./b.ts"]);
    expect(tests[1].runner).toEqual({
      kind: "call",
      ref: { module: "./a.ts", export: "g" },
      args: [],
    });
    expect(tests[0].verify).toMatchObject([
      {
        kind: "custom",
        ref: { module: "./b.ts", export: "default" },
        expected: undefined,
      },
    ]);
  });

  it("lets a test's call override the file's runner", () => {
    const { tests } = compile(`
runner: ./h.ts#run
params: { a: 1 }
tests:
  - name: uses the runner
  - name: uses the call
    call: ./m.ts#f
    args: [1]
`);

    expect(tests.map((test) => test.runner.kind)).toEqual(["runner", "call"]);
  });

  it("locates tests and verifiers, through aliases", () => {
    const { tests } = compile(`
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

  it("falls back to the test's location for merged-in verifiers", () => {
    const { tests } = compile(`
call: ./m.ts
tests:
  - name: a
    <<: { verify: [{ equal: 1 }] }
`);

    expect(tests[0].verify[0].location).toEqual({ line: 4, column: 5 });
  });

  it("treats an explicit null as the test's own params", () => {
    const { tests } = compile(`
runner: ./h.ts
params: { a: 1 }
tests:
  - name: a
    params: ~
`);

    expect(tests[0].runner).toMatchObject({ params: null });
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
      "an unknown key",
      "call: ./m.ts\ntests: [{ name: a, verfiy: [] }]",
      /verfiy/,
    ],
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
      "args with a runner",
      "runner: ./h.ts\ntests: [{ name: a, args: [] }]",
      /takes params, not args/,
    ],
    [
      "params with a call",
      "call: ./m.ts\ntests: [{ name: a, params: 1 }]",
      /takes args, not params/,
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
  ])("rejects %s", (_, source, message) => {
    expect(() => compile(source)).toThrow(YamlTestsError);
    expect(() => compile(source)).toThrow(message);
  });
});
