import type { TestContext } from "vitest";

/** A step that isn't a function: `run` gets the test's context and the step's params. */
export interface Step<Params = Record<string, unknown>> {
  /**
   * Checks the params before `run` gets them, so a wrong or unknown one fails
   * at its line in the YAML. A zod schema fits.
   */
  params?: ParamsSchema<Params>;
  run(context: TestContext, params: Params): unknown;
}

export interface ParamsSchema<Params> {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: Params }
    | { success: false; error: { issues: Array<ParamsIssue> } };
}

/** One problem with a step's params, as zod reports it. */
export interface ParamsIssue {
  code: string;
  path: Array<string | number>;
  message: string;
  /** The keys a strict schema doesn't take. */
  keys?: Array<string>;
}
