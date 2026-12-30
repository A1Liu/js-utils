import type { TestContext } from "vitest";

export type Result<T, E extends Error = Error> =
  | { ok: true; value: T; error?: undefined }
  | { ok: false; value?: undefined; error: E };

/** A step that isn't a function: `run` gets the test's context and the step's params. */
export interface Step<Params = Record<string, unknown>> {
  /**
   * Parses the params before `run` gets them; what it throws fails the step
   * at its line in the YAML. A zod schema fits.
   */
  params?: { parse(value: unknown): Params };
  run(context: TestContext, params: Params): unknown;
}
