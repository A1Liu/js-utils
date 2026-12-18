// What a compiled `*.test.yaml` module calls to register its tests. It reads
// and parses the YAML file itself, as the plugin did, so values keep their exact types and
// failures can point at YAML lines.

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
  const scope = scopeOf(fixtures);
  for (const spec of tests) {
    const register =
      spec.mode === "run" ? test.sequential : test.sequential[spec.mode];
    register(spec.name, (context) =>
      runTest(file, spec, scope, modules, context),
    );
  }
}

async function runTest(
  file: string,
  spec: ParsedTest,
  scope: Scope,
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
    const env = environment(file, modules, context);
    const { runner } = spec;
    const input =
      runner.kind === "call"
        ? await evaluateList(runner.args, scope, env, "args")
        : runner.params && (await evaluate(runner.params, scope, env));
    const expected: Array<unknown> = [];
    for (const verifier of spec.verify) {
      expected.push(
        verifier.kind === "throws"
          ? verifier.expected
          : verifier.expected &&
              (await evaluate(verifier.expected, scope, env)),
      );
    }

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

/** Fixtures by name, each with the scope it was declared in. */
export type Scope = ReadonlyMap<string, { expr: Expr; scope: Scope }>;

/** The scope after `fixtures`, where each one sees only those above it. */
export function scopeOf(fixtures: Array<{ name: string; expr: Expr }>): Scope {
  let scope: Scope = new Map();
  for (const { name, expr } of fixtures) {
    scope = new Map(scope).set(name, { expr, scope });
  }
  return scope;
}

export interface Env {
  file: string;
  /** The instance of a factory used in `scope`. */
  factory(expr: ExprFactory, scope: Scope): Promise<unknown>;
}

/** `expr` as plain data, with fixtures looked up in `scope`. */
export async function evaluate(
  expr: Expr,
  scope: Scope,
  env: Env,
): Promise<unknown> {
  switch (expr.kind) {
    case "value":
      return expr.value;
    case "map": {
      const entries = [];
      for (const [key, value] of expr.entries) {
        entries.push([key, await evaluate(value, scope, env)]);
      }
      return Object.fromEntries(entries);
    }
    case "array": {
      const items = [];
      for (const item of expr.items) {
        items.push(await evaluate(item, scope, env));
      }
      return items;
    }
    case "alias":
      return evaluate(expr.target, scope, env);
    case "fixture": {
      const fixture = scope.get(expr.name);
      if (!fixture) {
        return at(env.file, "fixture", expr.location, async () => {
          throw new Error(`no fixture named ${expr.name} in scope`);
        });
      }
      return evaluate(fixture.expr, fixture.scope, env);
    }
    case "factory":
      return env.factory(expr, scope);
  }
}

async function evaluateList(
  expr: Expr,
  scope: Scope,
  env: Env,
  what: string,
): Promise<Array<unknown>> {
  const value = await evaluate(expr, scope, env);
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
  modules: Modules,
  context: YamlTestContext,
): Env {
  const instances = new Map<ExprFactory, Promise<unknown>>();

  const create = async (expr: ExprFactory, scope: Scope): Promise<unknown> => {
    const args = await evaluateList(expr.args, scope, env, "factory args");
    return at(file, "factory", expr.location, async () => {
      const instance = await lookup(modules, expr.func)(...args);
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
    factory: (expr, scope) => {
      let instance = instances.get(expr);
      if (!instance) {
        instance = create(expr, scope);
        instances.set(expr, instance);
      }
      return instance;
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
  location: Location | undefined,
  body: () => Promise<T>,
): Promise<T> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof Error && error.stack && location) {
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
    if (!spec.verify.some((verifier) => verifier.kind === "throws")) {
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
