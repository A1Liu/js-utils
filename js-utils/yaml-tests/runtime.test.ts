import { describe, expect, it } from "vitest";
import { parseYamlTests } from "./parse.js";
import { runTest } from "./runtime.js";

describe("runTest", () => {
  it("fails at a name in defaults that the test doesn't have", async (context) => {
    const file = "x.test.yaml";
    const parsed = parseYamlTests(
      `
defaults:
  tests: { call: ./m.ts, args: [!from s] }
tests: [{ name: t, steps: [{}] }]
`,
      file,
    );
    const modules = { "./m.ts": { default: () => null } };

    await expect(
      runTest(file, parsed.tests[0], parsed, modules, context),
    ).rejects.toMatchObject({
      message: "no earlier step or fixture has id s",
      stack: expect.stringContaining("x.test.yaml:3:39"),
    });
  });
});
