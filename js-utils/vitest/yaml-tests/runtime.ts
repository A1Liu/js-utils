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
  type ParsedStep,
  type ParsedTest,
} from "./parse.js";
import { skipNote } from "./skip.js";
import { insertCallerFrame } from "./stack.js";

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
  const restoreEnv = applyEnv(spec.env);
  const cleanups: Array<() => unknown> = [];
  const env = environment(file, fixtures, modules, cleanups);

  const errors: Array<unknown> = [];
  try {
    await runSteps(spec, env, modules, test);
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

  const failures = errors.filter((error) => !skipNote(error));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      `${spec.name}: ${failures.length} errors`,
    );
  }
  const skipped = errors.map(skipNote).find(Boolean);
  if (skipped) test.skip(skipped.note);
}

/** Runs the steps in order, stopping at the first that fails. */
async function runSteps(
  spec: ParsedTest,
  env: Env,
  modules: Modules,
  test: TestContext,
): Promise<void> {
  for (const step of spec.steps) {
    const args = await evaluateList(step.args, env, "args");
    const checks: Array<["equal" | "match", unknown]> = [];
    for (const kind of ["equal", "match"] as const) {
      const expr = step.expect?.[kind];
      if (expr) checks.push([kind, await evaluate(expr, env)]);
    }

    // `fails` is checked here rather than with vitest's `test.fails`, which
    // would also count a typo'd fixture or a failed cleanup as the expected
    // failure.
    let output: unknown;
    try {
      output = await runStep(env.file, step, args, checks, modules, test);
    } catch (error) {
      if (spec.mode !== "fails" || skipNote(error)) throw error;
      return;
    }
    if (step.id !== undefined) env.outputs.set(step.id, output);
  }

  if (spec.mode === "fails") {
    await at(env.file, "fails", spec.location, async () => {
      throw new Error("expected this test to fail, but it passed");
    });
  }
}

/** The step's output: what the call returned, or what it threw if expected. */
async function runStep(
  file: string,
  step: ParsedStep,
  args: Array<unknown>,
  checks: Array<["equal" | "match", unknown]>,
  modules: Modules,
  test: TestContext,
): Promise<unknown> {
  const throws = step.expect?.throws;
  const outcome = await at(file, step.id ?? "step", step.location, async () => {
    try {
      return { ok: true, value: await lookup(modules, step.call)(...args) };
    } catch (error) {
      if (throws === undefined || skipNote(error)) throw error;
      return { ok: false, value: error };
    }
  });
  if (!step.expect) return outcome.value;

  return at(file, "expect", step.expect.location, async () => {
    if (throws !== undefined) {
      checkThrow(outcome, throws, test);
      return outcome.value;
    }
    for (const [kind, expected] of checks) {
      if (kind === "equal") test.expect(outcome.value).toEqual(expected);
      else test.expect(outcome.value).toMatchObject(expected as object);
    }
    return outcome.value;
  });
}

function checkThrow(
  outcome: { ok: boolean; value: unknown },
  expected: ExpectedThrow,
  test: TestContext,
): void {
  if (outcome.ok) {
    throw new Error(
      `expected the call to throw, but it returned ${inspect(outcome.value)}`,
    );
  }
  if (expected === true) return;

  const error = outcome.value as { message?: unknown; name?: unknown };
  if (expected.message !== undefined) {
    test.expect(String(error?.message ?? error)).toContain(expected.message);
  }
  if (expected.name !== undefined) {
    test.expect(error?.name).toBe(expected.name);
  }
}

export interface Env {
  file: string;
  fixtures: ReadonlyMap<string, Expr>;
  /** The instance of a factory, created the first time it's needed. */
  factory(expr: ExprFactory): Promise<unknown>;
  /** Each earlier step's output, by id. */
  outputs: Map<string, unknown>;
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
    case "from": {
      let value = env.outputs.get(expr.id);
      for (const [index, key] of expr.path.entries()) {
        if (value === null || value === undefined) {
          const path = [expr.id, ...expr.path.slice(0, index)].join(".");
          return at(env.file, "from", expr.location, async () => {
            throw new TypeError(`${path} is ${value}, so it has no ${key}`);
          });
        }
        value = (value as Record<string, unknown>)[key];
      }
      return value;
    }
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
  cleanups: Array<() => unknown>,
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
      cleanups.push(dispose);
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
    outputs: new Map(),
  };
  return env;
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

/** Restores the whole env, so writes a step makes are undone too. */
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
