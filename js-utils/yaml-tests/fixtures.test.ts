import { describe, expect, it } from "vitest";
import { parseYamlTests } from "./parse.js";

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

  it("orders merged fixtures where the merge is", () => {
    const { fixtures } = parse(`
base: &base { user: { name: a } }
fixtures:
  <<: *base
  team: { lead: !from user }
tests: [{ name: t, steps: [${step}] }]
`);

    expect([...fixtures.keys()]).toEqual(["user", "team"]);
  });
});
