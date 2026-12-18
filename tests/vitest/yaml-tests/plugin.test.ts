import { yamlTests, YamlTestsError } from "@a1liu/js-utils/vitest/yaml-tests";
import { describe, expect, it } from "vitest";

const transform = (source: string, id = "/t/x.test.yaml") =>
  yamlTests().transform(source, id);

const importsOf = (source: string) =>
  [
    ...(transform(source)?.code ?? "").matchAll(
      /import \* as m\d+ from (".*")/g,
    ),
  ].map((match) => JSON.parse(match[1]));

describe("yamlTests", () => {
  it("imports each module once, in first-use order", () => {
    expect(
      importsOf(`
call: ./a.ts#f
tests:
  - name: one
    verify:
      - verifier: ./b.ts
  - name: two
    call: ./a.ts#g
`),
    ).toEqual(["./a.ts", "./b.ts"]);
  });

  it.each([
    ["./m.ts", "./m.ts"],
    ["./m.ts#f", "./m.ts"],
    ["#lib/h.ts", "#lib/h.ts"],
    ["#lib/h.ts#f", "#lib/h.ts"],
    ["./a#b/c.ts#f", "./a#b/c.ts"],
    ["lodash#sum", "lodash"],
  ])("imports the module of the ref %s", (ref, module) => {
    expect(
      importsOf(`call: ${JSON.stringify(ref)}\ntests: [{ name: a }]`),
    ).toEqual([module]);
  });

  it.each([
    ["ids with a query", "/t/x.test.yaml?raw"],
    ["other files", "/t/x.yaml"],
  ])("skips %s", (_, id) => {
    expect(transform("not: [yaml", id)).toBeUndefined();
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
    expect(() => transform(source)).toThrow(YamlTestsError);
    expect(() => transform(source)).toThrow(message);
  });
});
