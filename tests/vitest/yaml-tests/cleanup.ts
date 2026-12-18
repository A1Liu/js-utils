import type { Runner } from "@a1liu/js-utils/vitest/yaml-tests";

const log: Array<string> = [];

export const throwingCleanup: Runner = (_, { onCleanup }) => {
  onCleanup(() => log.push("first"));
  onCleanup(() => {
    throw new Error("cleanup failed");
  });
};

export function cleanupLog(): Array<string> {
  return log;
}
