import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { test, type TestContext } from "vitest";
import type { Expr } from "./expr.js";
import {
  parseYamlTests,
  type ExpectedThrow,
  type Location,
  type ModuleRef,
  type ParsedFixture,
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
  fixtures: ReadonlyMap<string, ParsedFixture>,
  modules: Modules,
  test: TestContext,
): Promise<void> {
  const restoreEnv = applyEnv(spec.env);
  const cleanups: Array<() => Promise<unknown>> = [];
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

/**
 * Runs the steps in order, stopping at the first that fails. With `fails`,
 * that failure passes the test, but not one evaluating a step's args or
 * expectations, so a broken fixture still fails it.
 */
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
  /** Each earlier step's output, by id. */
  outputs: Map<string, unknown>;
  /** A fixture's output, made the first time this test needs it. */
  fixture(name: string): Promise<unknown>;
}

/** `expr` as plain data. */
export async function evaluate(expr: Expr, env: Env): Promise<unknown> {
  switch (expr.kind) {
    case "value":
      return expr.value;
    case "map": {
      const entries = [];
      for (const [key, value] of expr.entries) {
        entries.push([key, await evaluate(value, env)]);
      }
      return Object.fromEntries(entries);
    }
    case "array": {
      const items = [];
      for (const item of expr.items) items.push(await evaluate(item, env));
      return items;
    }
    case "fixture":
      return env.fixture(expr.name);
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
): Promise<Array<unknown>> {
  const value = await evaluate(expr, env);
  if (Array.isArray(value)) return value;
  return at(env.file, what, expr.location, async () => {
    throw new TypeError(`${what} must be a list`);
  });
}

/**
 * Calls each fixture once for this test, however many times it's referenced,
 * and queues its cleanup.
 */
function environment(
  file: string,
  fixtures: ReadonlyMap<string, ParsedFixture>,
  modules: Modules,
  cleanups: Array<() => Promise<unknown>>,
): Env {
  const outputs = new Map<string, Promise<unknown>>();

  const make = async (fixture: ParsedFixture): Promise<unknown> => {
    const args = await evaluateList(fixture.args, env, "args");
    const label = `fixture ${fixture.name}`;
    return at(file, label, fixture.location, async () => {
      const output = await lookup(modules, fixture.call)(...args);
      const cleanup = fixture.cleanup
        ? () => lookup(modules, fixture.cleanup!)(output)
        : disposerOf(output);
      if (cleanup) {
        cleanups.push(() =>
          at(file, `cleanup ${fixture.name}`, fixture.location, async () =>
            cleanup(),
          ),
        );
      }
      return output;
    });
  };

  const env: Env = {
    file,
    outputs: new Map(),
    fixture: (name) => {
      let output = outputs.get(name);
      if (!output) {
        output = make(fixtures.get(name)!);
        outputs.set(name, output);
      }
      return output;
    },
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
