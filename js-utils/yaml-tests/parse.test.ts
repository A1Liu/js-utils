import { describe, expect, it } from "vitest";
import { parseYamlTests } from "./parse.js";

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
});
