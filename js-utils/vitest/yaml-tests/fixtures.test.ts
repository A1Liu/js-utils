import { describe, expect, it } from "vitest";
import { compileYamlTests, YamlTestsError } from "./compile.js";

const compile = (source: string) => compileYamlTests(source, "x.test.yaml");

describe("fixtures", () => {
  it("replaces references in args, params and expectations", () => {
    const { tests } = compile(`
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

    expect(tests[0].runner).toMatchObject({ args: [{ name: "a" }, 2] });
    expect(tests[0].verify).toMatchObject([
      { kind: "equal", expected: { name: "a" } },
      { kind: "custom", expected: { users: [{ name: "a" }] } },
    ]);
    expect(tests[1].runner).toMatchObject({ params: { name: "a" } });
  });

  it("gives every reference its own copy", () => {
    const { tests } = compile(`
call: ./m.ts
fixtures:
  list: [1]
tests:
  - name: a
    args: [!fixture list, !fixture list]
  - name: b
    args: [!fixture list]
`);
    const [first, second] = tests.map((test) => test.runner);
    if (first.kind !== "call" || second.kind !== "call") throw new Error();

    expect(first.args[0]).toEqual([1]);
    expect(first.args[0]).not.toBe(first.args[1]);
    expect(first.args[0]).not.toBe(second.args[0]);
  });

  it("resolves fixtures that reference other fixtures", () => {
    const { tests } = compile(`
call: ./m.ts
fixtures:
  team: { lead: !fixture user }
  user: { name: a }
tests:
  - name: a
    args: [!fixture team]
`);

    expect(tests[0].runner).toMatchObject({
      args: [{ lead: { name: "a" } }],
    });
  });

  it("locates a verifier that comes from a fixture at its use", () => {
    const { tests } = compile(`
call: ./m.ts
fixtures:
  check: { equal: 1 }
tests:
  - name: a
    verify:
      - !fixture check
`);

    expect(tests[0].verify[0]).toMatchObject({
      kind: "equal",
      expected: 1,
      location: { line: 8, column: 18 },
    });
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
  ])("rejects %s", (_, source, message) => {
    expect(() => compile(source)).toThrow(YamlTestsError);
    expect(() => compile(source)).toThrow(message);
  });
});
