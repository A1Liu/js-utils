import { describe, expect, it } from "vitest";
import { insertCallerFrame } from "../../../src/vitest/yaml-tests/stack";

const frame = "    at equal (/t/a.test.yaml:7:9)";

describe("insertCallerFrame", () => {
  it("goes above the first caller frame, below user frames", () => {
    const stack = [
      "Error: boom",
      "  with a second message line",
      "    at divide (/t/math.ts:6:22)",
      "    at run (/lib/runtime.ts:10:1)",
      "    at runTest (/lib/runtime.ts:20:1)",
    ].join("\n");

    expect(insertCallerFrame(stack, frame, ["/lib/runtime.ts"])).toBe(
      [
        "Error: boom",
        "  with a second message line",
        "    at divide (/t/math.ts:6:22)",
        frame,
        "    at run (/lib/runtime.ts:10:1)",
        "    at runTest (/lib/runtime.ts:20:1)",
      ].join("\n"),
    );
  });

  it("matches callers by file URL too", () => {
    const stack = "Error: boom\n    at run (file:///lib/runtime.js:1:1)";

    expect(insertCallerFrame(stack, frame, ["file:///lib/runtime.js"])).toBe(
      `Error: boom\n${frame}\n    at run (file:///lib/runtime.js:1:1)`,
    );
  });

  it("goes at the bottom without a caller frame", () => {
    const stack = "Error: boom\n    at divide (/t/math.ts:6:22)";

    expect(insertCallerFrame(stack, frame, ["/lib/runtime.ts"])).toBe(
      `${stack}\n${frame}`,
    );
  });
});
