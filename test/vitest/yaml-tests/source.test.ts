import { describe, expect, it } from "vitest";
import { toSource } from "../../../js-utils/vitest/yaml-tests/source";

const roundTrip = (value: unknown): unknown =>
  new Function(`return ${toSource(value)};`)();

describe("toSource", () => {
  it.each([
    ["non-finite numbers", [Infinity, -Infinity, NaN, -0]],
    ["bigints", BigInt("12345678901234567890")],
    ["bytes", new Uint8Array([1, 2])],
    ["sets", new Set([1, "a"])],
    ["maps", new Map([["a", { b: 1 }]])],
    ["dates", new Date("2026-01-01T00:00:00Z")],
    ["nested plain values", { a: [1, "x", null, true], b: { c: undefined } }],
  ])("round-trips %s", (_, value) => {
    expect(roundTrip(value)).toEqual(value);
  });

  it("keeps a __proto__ key as an own key", () => {
    const value = JSON.parse('{"__proto__": {"x": 1}}');
    const result = roundTrip(value) as object;

    expect(Object.keys(result)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });

  it("rejects class instances", () => {
    expect(() => toSource(new (class Thing {})())).toThrow(/Thing/);
  });
});
