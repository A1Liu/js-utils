const SKIP = Symbol.for("@a1liu/js-utils/vitest/yaml-tests/skip");

/** Skips the running YAML test, from a step or a fixture, after its cleanups. */
export function skip(note?: string): never {
  throw Object.assign(new Error(note ?? "skipped"), { [SKIP]: note });
}

/** The note `error` carries if `skip` threw it. */
export function skipNote(error: unknown): { note?: string } | undefined {
  if (typeof error !== "object" || error === null || !(SKIP in error)) {
    return undefined;
  }
  return { note: error[SKIP] as string | undefined };
}
