import type { TestContext } from "vitest";

/** Shared by a test's runner and verifiers. */
export interface YamlTestContext {
  /** The `*.test.yaml` file's path. */
  file: string;
  name: string;
  test: TestContext;
  /** Scratch space a runner fills for its verifiers, e.g. a DB handle. */
  state: Record<string, unknown>;
  /** Runs after the verifiers, last registered first, before env is restored. */
  onCleanup(cleanup: () => unknown): void;
}

export type RunOutcome =
  | { ok: true; value: unknown }
  | { ok: false; error: unknown };

export interface VerifyContext extends YamlTestContext {
  outcome: RunOutcome;
}

/** Runs a test: `run` gets the test's `args`, and returns the run's outcome. */
export interface TestRunner {
  run(...args: Array<unknown>): unknown;
}

/**
 * Makes a `TestRunner` for one test: a class constructed with the test's
 * context, or a function called with it.
 */
export type Runner =
  | (new (context: YamlTestContext) => TestRunner)
  | ((context: YamlTestContext) => TestRunner | Promise<TestRunner>);

/** Throws (e.g. via `context.test.expect`) when the run doesn't match. */
export type Verifier<Expected = unknown> = (
  expected: Expected,
  context: VerifyContext,
) => unknown;
