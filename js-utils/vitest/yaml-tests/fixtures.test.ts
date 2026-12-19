import { describe, expect, it } from "vitest";
import { parseYamlTests, YamlTestsError } from "./parse.js";
import { evaluate, type Env } from "./runtime.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

/** The last step's args, with each fixture standing in for its output. */
const lastArgs = (source: string, outputs: Record<string, unknown> = {}) => {
  const { tests } = parse(source);
  const env: Env = {
    file: "x.test.yaml",
    outputs: new Map(Object.entries(outputs)),
    fixture: async (name) => `output of ${name}`,
  };
  return evaluate(tests[0].steps.at(-1)!.args, env);
};

describe("references", () => {
  it("resolves fixtures in args and expectations", () => {
    const { tests } = parse(`
fixtures:
  user: { call: ./m.ts#user }
tests:
  - name: t
    steps:
      - call: ./m.ts
        args: [!fixture user, { users: [!fixture user] }]
        expect: { equal: !fixture user }
`);
    const [step] = tests[0].steps;

    expect(step.args).toMatchObject({
      kind: "array",
      items: [{ kind: "fixture", name: "user" }, { kind: "map" }],
    });
    expect(step.expect?.equal).toMatchObject({ kind: "fixture", name: "user" });
  });

  it("evaluates fixtures to their outputs", async () => {
    const args = await lastArgs(`
fixtures:
  user: { call: ./m.ts#user }
tests:
  - name: t
    steps: [{ call: ./m.ts, args: [!fixture user, [!fixture user]] }]
`);

    expect(args).toEqual(["output of user", ["output of user"]]);
  });

  it("evaluates an earlier step's output, and a path into it", async () => {
    const args = await lastArgs(
      `
tests:
  - name: t
    steps:
      - { id: first, call: ./m.ts }
      - { call: ./m.ts, args: [!from first, !from first.a.0] }
`,
      { first: { a: ["x"] } },
    );

    expect(args).toEqual([{ a: ["x"] }, "x"]);
  });

  it("fails on a path through nothing, at the reference", async () => {
    const error = await lastArgs(
      `
tests:
  - name: t
    steps:
      - { id: first, call: ./m.ts }
      - { call: ./m.ts, args: [!from first.a.b] }
`,
      { first: {} },
    ).catch((error: Error) => error);

    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(
      "first.a is undefined, so it has no b",
    );
    expect((error as Error).stack).toContain("x.test.yaml:6:38");
  });

  it("lets a fixture use one declared above it", () => {
    const { fixtures } = parse(`
fixtures:
  conn: { call: ./db.ts#connect }
  db: { call: ./db.ts#open, args: [!fixture conn] }
tests: [{ name: t, steps: [{ call: ./m.ts, args: [!fixture db] }] }]
`);

    expect(fixtures.get("db")?.args).toMatchObject({
      items: [{ kind: "fixture", name: "conn" }],
    });
  });

  it("applies merge keys inside a fixture", () => {
    const { fixtures } = parse(`
fixtures:
  db:
    <<: { call: ./db.ts#open }
    args: [main]
tests: [{ name: t, steps: [{ call: ./m.ts }] }]
`);

    expect(fixtures.get("db")?.call).toEqual({
      module: "./db.ts",
      export: "open",
    });
  });

  it.each([
    [
      "an unknown fixture",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!fixture nope] }] }]",
      /x\.test\.yaml:1:60: no fixture named nope/,
    ],
    [
      "a fixture using one below it",
      "fixtures:\n  a: { call: ./m.ts, args: [!fixture b] }\n  b: { call: ./m.ts }\ntests: [{ name: t, steps: [{ call: ./m.ts }] }]",
      /x\.test\.yaml:2:38: a fixture can only use fixtures declared above it/,
    ],
    [
      "a fixture using itself",
      "fixtures:\n  a: { call: ./m.ts, args: [!fixture a] }\ntests: [{ name: t, steps: [{ call: ./m.ts }] }]",
      /declared above it/,
    ],
    [
      "a step output in a fixture",
      "fixtures:\n  a: { call: ./m.ts, args: [!from s] }\ntests: [{ name: t, steps: [{ call: ./m.ts }] }]",
      /!from only works in a test's steps/,
    ],
    [
      "an unknown step",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!from s] }] }]",
      /x\.test\.yaml:1:57: no earlier step has id s/,
    ],
    [
      "a later step",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!from s] }, { id: s, call: ./m.ts }] }]",
      /no earlier step has id s/,
    ],
    [
      "a step's own output",
      "tests: [{ name: t, steps: [{ id: s, call: ./m.ts, args: [!from s] }] }]",
      /no earlier step has id s/,
    ],
    [
      "a reference that isn't a name",
      "tests: [{ name: t, steps: [{ call: ./m.ts, args: [!fixture { a: 1 }] }] }]",
      /!fixture takes a fixture name/,
    ],
    [
      "a fixture merged with <<",
      "fixtures: { base: { call: ./m.ts } }\ntests: [{ name: t, steps: [{ call: ./m.ts, args: [{ <<: !fixture base }] }] }]",
      /a merge takes maps/,
    ],
    [
      "a fixture as a whole step",
      "fixtures: { s: { call: ./m.ts } }\ntests: [{ name: t, steps: [!fixture s] }]",
      /!fixture only works in args and expect/,
    ],
    [
      "a fixture as a call",
      "fixtures: { fn: { call: ./m.ts } }\ntests: [{ name: t, steps: [{ call: !fixture fn }] }]",
      /!fixture only works in args and expect/,
    ],
  ])("rejects %s", (_, source, message) => {
    expect(() => parse(source)).toThrow(YamlTestsError);
    expect(() => parse(source)).toThrow(message);
  });
});
