import { describe, expect, it } from "vitest";
import { parseYamlTests } from "./parse.js";

const parse = (source: string) => parseYamlTests(source, "x.test.yaml");

describe("parseYamlTests", () => {
  it("parses fixtures in order", () => {
    const { fixtures } = parse(`
fixtures:
  a: { call: ./m.ts#f }
  b: { call: ./m.ts#g, args: [!from a.x] }
tests:
  - name: t
    steps: [{ call: ./m.ts#g, args: [!from b] }]
`);

    expect([...fixtures.keys()]).toEqual(["a", "b"]);
    expect(fixtures.get("b")).toMatchObject({
      call: { module: "./m.ts", export: "g" },
    });
  });
});
