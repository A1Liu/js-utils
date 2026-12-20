import type { TestContext } from "vitest";

/** A step that isn't a function: `run` gets the test's context and the step's params. */
export interface Step<Params = Record<string, unknown>> {
  run(context: TestContext, params: Params): unknown;
}

/** The vitest fixture holding each test's scope. */
export const SCOPE = "yamlScope$";
