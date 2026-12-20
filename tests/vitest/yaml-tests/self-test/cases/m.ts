import type { Step } from "@a1liu/js-utils/vitest/yaml-tests";
import { record } from "../harness.js";

export { record };

export function add(a: number, b: number): number {
  return a + b;
}

export function id<T>(value: T): T {
  return value;
}

export function fail(): never {
  throw new Error("failed");
}

export function nothing(): null {
  return null;
}

export function notDisposable(): object {
  return {};
}

export const notAStep = { name: "x" };

export const skipping: Step = { run: ({ skip }) => skip("no database") };

export const capture: Step = { run: (_, params) => params };

/** Records its disposal, and fails it when named `bad`. */
class Resource implements Disposable {
  constructor(
    readonly name: string,
    readonly parts: Array<unknown>,
  ) {}

  [Symbol.dispose](): void {
    if (this.name === "bad") throw new Error("cleanup failed");
    record(`dispose ${this.name}`);
  }
}

export function open(name: string, ...parts: Array<unknown>): Resource {
  return new Resource(name, parts);
}
