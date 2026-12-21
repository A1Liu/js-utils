import type { Step } from "@a1liu/js-utils/yaml-tests";
import { z } from "zod";
import { record } from "./harness.js";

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

export const throwing = {
  get property(): never {
    throw new Error("getter failed");
  },
};

export const skipping: Step = { run: ({ skip }) => skip("no database") };

export const capture: Step = { run: (_, params) => params };

/** Records its disposal, and fails it when named `bad`. */
class Resource implements Disposable {
  constructor(readonly name: string) {}

  [Symbol.dispose](): void {
    if (this.name === "bad") throw new Error("cleanup failed");
    record(`dispose ${this.name}`);
  }
}

export function open(name: string): Resource {
  return new Resource(name);
}

const Checked = z
  .object({
    a: z.number(),
  })
  .strict();

/** Returns its params, once its schema has parsed them. */
export const checked: Step<z.output<typeof Checked>> = {
  params: Checked,
  run: (_, params) => params,
};
