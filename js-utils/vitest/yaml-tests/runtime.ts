import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { test, type TestContext } from "vitest";
import type { Expr, ExprFactory } from "./expr.js";
import {
  parseYamlTests,
  type ExpectedThrow,
  type Location,
  type ModuleRef,
  type ParsedTest,
  type ParsedVerifier,
} from "./parse.js";
import { insertCallerFrame } from "./stack.js";
import type { RunOutcome, VerifyContext, YamlTestContext } from "./types.js";

type Modules = Record<string, Record<string, unknown>>;

export function defineYamlTests(file: string, modules: Modules): void {
  const { fixtures, tests } = parseYamlTests(readFileSync(file, "utf8"), file);
  for (const spec of tests) {
    const register =
      spec.mode === "skip" || spec.mode === "only"
        ? test.sequential[spec.mode]
        : test.sequential;
    register(spec.name, (context) =>
      runTest(file, spec, fixtures, modules, context),
    );
  }
}

/** Runs one parsed test, throwing what fails it. */
export async function runTest(
  file: string,
  spec: ParsedTest,
  fixtures: ReadonlyMap<string, Expr>,
  modules: Modules,
  test: TestContext,
): Promise<void> {
  const cleanups: Array<() => unknown> = [];
  const context: YamlTestContext = {
    file,
    name: spec.name,
    test,
    state: {},
    onCleanup: (cleanup) => cleanups.push(cleanup),
  };
  const restoreEnv = applyEnv(spec.env);

  const errors: Array<unknown> = [];
  try {
    const env = environment(file, fixtures, modules, context);
    const { runner } = spec;
    const input =
      runner.kind === "call"
        ? await evaluateList(runner.args, env, "args")
        : runner.params && (await evaluate(runner.params, env));
    const expected: Array<unknown> = [];
    for (const verifier of spec.verify) {
      expected.push(
        verifier.kind === "throws"
          ? verifier.expected
          : verifier.expected && (await evaluate(verifier.expected, env)),
      );
    }

    // `fails` is checked here rather than with vitest's `test.fails`, which
    // would also count a typo'd fixture or a failed cleanup as the expected
    // failure.
    let failed = false;
    try {
      const outcome = await at(file, "run", spec.location, () =>
        run(spec, input, modules, context),
      );
      const verifyContext: VerifyContext = { ...context, outcome };
      for (const [index, verifier] of spec.verify.entries()) {
        await at(file, verifier.kind, verifier.location, () =>
          verify(verifier, expected[index], modules, verifyContext),
        );
      }
    } catch (error) {
      if (spec.mode !== "fails" || isSkip(error)) throw error;
      failed = true;
    }
    if (spec.mode === "fails" && !failed) {
      await at(file, "fails", spec.location, async () => {
        throw new Error("expected this test to fail, but it passed");
      });
    }
  } catch (error) {
    errors.push(error);
  }

  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  restoreEnv();

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, `${spec.name}: ${errors.length} errors`);
  }
}

export interface Env {
  file: string;
  fixtures: ReadonlyMap<string, Expr>;
  /** The instance of a factory, created the first time it's needed. */
  factory(expr: ExprFactory): Promise<unknown>;
}

/**
 * `expr` as plain data. A fixture is evaluated only where it's referenced, and
 * afresh each time, so every reference gets its own copy.
 */
export async function evaluate(
  expr: Expr,
  env: Env,
  inFixture = false,
): Promise<unknown> {
  switch (expr.kind) {
    case "value":
      return expr.value;
    case "map": {
      const entries = [];
      for (const [key, value] of expr.entries) {
        entries.push([key, await evaluate(value, env, inFixture)]);
      }
      return Object.fromEntries(entries);
    }
    case "array": {
      const items = [];
      for (const item of expr.items) {
        items.push(await evaluate(item, env, inFixture));
      }
      return items;
    }
    case "fixture": {
      const fixture = env.fixtures.get(expr.name);
      if (inFixture || !fixture) {
        return at(env.file, "fixture", expr.location, async () => {
          throw new Error(
            inFixture
              ? "a fixture can't use other fixtures"
              : `no fixture named ${expr.name}`,
          );
        });
      }
      return evaluate(fixture, env, true);
    }
    case "factory":
      return env.factory(expr);
  }
}

async function evaluateList(
  expr: Expr,
  env: Env,
  what: string,
  inFixture = false,
): Promise<Array<unknown>> {
  const value = await evaluate(expr, env, inFixture);
  if (Array.isArray(value)) return value;
  return at(env.file, what, expr.location, async () => {
    throw new TypeError(`${what} must be a list`);
  });
}

/**
 * Calls each factory once for this test, however many times it's referenced,
 * and disposes its instance with the test's cleanups.
 */
function environment(
  file: string,
  fixtures: ReadonlyMap<string, Expr>,
  modules: Modules,
  context: YamlTestContext,
): Env {
  const instances = new Map<ExprFactory, Promise<unknown>>();

  const create = async (expr: ExprFactory): Promise<unknown> => {
    const args = await evaluateList(expr.args, env, "factory args", true);
    return at(file, "factory", expr.location, async () => {
      const instance = await lookup(modules, expr.func)(...args);
      if (instance === null || instance === undefined) return instance;
      const dispose = disposerOf(instance);
      if (!dispose) {
        const { module, export: name } = expr.func;
        throw new TypeError(
          `${module}#${name} returned neither a Disposable nor an AsyncDisposable`,
        );
      }
      context.onCleanup(dispose);
      return instance;
    });
  };

  const env: Env = {
    file,
    fixtures,
    factory: (expr) => {
      let instance = instances.get(expr);
      if (!instance) {
        instance = create(expr);
        instances.set(expr, instance);
      }
      return instance;
    },
  };
  return env;
}

/** Whether `error` is what `context.test.skip()` throws to stop a test. */
function isSkip(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "VITEST_PENDING";
}

function disposerOf(value: unknown): (() => unknown) | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const target = value as Partial<AsyncDisposable & Disposable>;
  const asyncDispose = target[Symbol.asyncDispose];
  if (typeof asyncDispose === "function") return () => asyncDispose.call(value);
  const dispose = target[Symbol.dispose];
  if (typeof dispose === "function") return () => dispose.call(value);
  return undefined;
}

const self = [import.meta.url, fileURLToPath(import.meta.url)];

/** Adds the YAML location to the stack of what `body` throws. */
async function at<T>(
  file: string,
  label: string,
  location: Location,
  body: () => Promise<T>,
): Promise<T> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof Error && error.stack) {
      const frame = `    at ${label} (${file}:${location.line}:${location.column})`;
      error.stack = insertCallerFrame(error.stack, frame, self);
    }
    throw error;
  }
}

/** `input` is the evaluated args for a call, or params for a runner. */
async function run(
  spec: ParsedTest,
  input: unknown,
  modules: Modules,
  context: YamlTestContext,
): Promise<RunOutcome> {
  const { runner } = spec;
  const fn = lookup(modules, runner.ref);
  try {
    const value =
      runner.kind === "call"
        ? await fn(...(input as Array<unknown>))
        : await fn(input, context);
    return { ok: true, value };
  } catch (error) {
    if (
      isSkip(error) ||
      !spec.verify.some((verifier) => verifier.kind === "throws")
    ) {
      throw error;
    }
    return { ok: false, error };
  }
}

async function verify(
  verifier: ParsedVerifier,
  expected: unknown,
  modules: Modules,
  context: VerifyContext,
): Promise<void> {
  const { expect } = context.test;
  const { outcome } = context;

  switch (verifier.kind) {
    case "equal":
      expect(valueOf(outcome)).toEqual(expected);
      return;
    case "match":
      expect(valueOf(outcome)).toMatchObject(expected as object);
      return;
    case "throws":
      checkThrow(outcome, expected as ExpectedThrow, context);
      return;
    case "custom":
      await lookup(modules, verifier.ref)(expected, context);
      return;
  }
}

function valueOf(outcome: RunOutcome): unknown {
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

function checkThrow(
  outcome: RunOutcome,
  expected: ExpectedThrow,
  { test }: VerifyContext,
): void {
  if (outcome.ok) {
    throw new Error(
      `expected the run to throw, but it returned ${inspect(outcome.value)}`,
    );
  }
  if (expected === true) return;

  const error = outcome.error as { message?: unknown; name?: unknown };
  if (expected.message !== undefined) {
    test.expect(String(error?.message ?? error)).toContain(expected.message);
  }
  if (expected.name !== undefined) {
    test.expect(error?.name).toBe(expected.name);
  }
}

function lookup(
  modules: Modules,
  ref: ModuleRef,
): (...args: Array<unknown>) => unknown {
  const fn = modules[ref.module]?.[ref.export];
  if (typeof fn !== "function") {
    throw new Error(`${ref.module} has no function export named ${ref.export}`);
  }
  return fn as (...args: Array<unknown>) => unknown;
}

/** Restores the whole env, so writes a runner or verifier makes are undone too. */
function applyEnv(env: Record<string, string | null>): () => void {
  const snapshot = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) delete process.env[key];
    }
    Object.assign(process.env, snapshot);
  };
}
