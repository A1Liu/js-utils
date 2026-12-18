import { inspect } from "node:util";

export function echo(params: unknown): unknown {
  return params;
}

/** A string, so the check doesn't depend on how `expected` is embedded. */
export function show(value: unknown): string {
  return inspect(value);
}

export function ownKeys(value: object): Array<string> {
  return Object.keys(value);
}
