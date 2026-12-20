import type { Step } from "@a1liu/js-utils/yaml-tests";

/** The name of the test it runs in, and its params. */
export const capture: Step = {
  run: (context, params) => ({ test: context.task.name, params }),
};

export function same(a: unknown, b: unknown): boolean {
  return a === b;
}
