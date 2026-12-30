import { describe, expect, it } from "vitest";
import { parseYamlTests } from "./parse.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

const step = "{ call: ./m.ts }";

describe("fixtures", () => {
  it("orders merged fixtures where the merge is", () => {
    const { fixtures } = parse(`
base: &base { user: { value: { name: a } } }
fixtures:
  <<: *base
  team: { value: { lead: !from user } }
tests: [{ name: t, steps: [${step}] }]
`);

    expect([...fixtures.keys()]).toEqual(["user", "team"]);
  });
});
