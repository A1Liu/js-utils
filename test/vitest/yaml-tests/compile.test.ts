import { describe, expect, it } from "vitest";
import {
  compileYamlTests,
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
    expect(tests[0].verify).toEqual([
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
      /empty verifier/,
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
    ["a bad ref", "call: ./m.ts#a#b\ntests: [{ name: a }]", /path#export/],
  ])("rejects %s", (_, source, message) => {
    expect(() => compile(source)).toThrow(YamlTestsError);
    expect(() => compile(source)).toThrow(message);
  });
});
