/**
 * A JS expression that rebuilds `value`. Unlike JSON it keeps non-finite
 * numbers, `__proto__` keys, and the binary, set, map and date values YAML
 * tags produce.
 */
export function toSource(value: unknown): string {
  switch (typeof value) {
    case "undefined":
      return "undefined";
    case "boolean":
    case "string":
      return JSON.stringify(value);
    case "number":
      return Object.is(value, -0) ? "-0" : String(value);
    case "bigint":
      return `${value}n`;
  }

  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(toSource).join(", ")}]`;
  if (value instanceof Uint8Array) {
    return `new Uint8Array(${toSource([...value])})`;
  }
  if (value instanceof Set) return `new Set(${toSource([...value])})`;
  if (value instanceof Map) return `new Map(${toSource([...value])})`;
  if (value instanceof Date) return `new Date(${value.getTime()})`;

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`can't embed a ${prototype?.constructor?.name} value`);
  }
  const entries = Object.entries(value as object).map(
    ([key, item]) => `[${JSON.stringify(key)}]: ${toSource(item)}`,
  );
  return `{ ${entries.join(", ")} }`;
}
