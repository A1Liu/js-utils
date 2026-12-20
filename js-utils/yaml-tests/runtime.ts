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
  refKey,
  type ParsedDefaults,
  type ParsedFile,
  type ParsedStep,
  type ParsedTest,
} from "./parse.js";
import { insertCallerFrame } from "./stack.js";
import type { Step } from "./types.js";

type Modules = Record<string, Record<string, unknown>>;

/** Queues `value`'s disposal, once, and returns whether it's disposable. */
type DisposeLater = (value: unknown) => boolean;

type Checks = Array<["equal" | "match", unknown]>;

export function defineYamlTests(file: string, modules: Modules): void {
  const parsed = parseYamlTests(readFileSync(file, "utf8"), file);
  for (const spec of parsed.tests) {
    const register =
      spec.mode === "run" ? test.sequential : test.sequential[spec.mode];
    register(spec.name, (context) =>
      runTest(file, spec, parsed, modules, context),
    );
  }
}

/**
 * Runs one parsed test, throwing what fails it. A lazy step runs the first
 * time a step uses its output.
 */
export async function runTest(
  file: string,
  spec: ParsedTest,
  {
    fixtures,
    lazy,
    defaults,
  }: Pick<ParsedFile, "fixtures" | "lazy" | "defaults">,
  modules: Modules,
  test: TestContext,
): Promise<void> {
  const restoreEnv = applyEnv(spec.env);
  const disposals = new Map<unknown, () => unknown>();
  const disposeLater: DisposeLater = (value) => {
    const dispose = disposerOf(value);
    if (dispose && !disposals.has(value)) disposals.set(value, dispose);
    return dispose !== undefined;
  };
  const execute = async (step: ParsedStep): Promise<unknown> => {
    const invoke = await prepare(step, defaults, env, modules, test);
    const checks: Checks = [];
    for (const kind of ["equal", "match"] as const) {
      const expr = step.expect?.[kind];
      if (expr) checks.push([kind, await evaluate(expr, env)]);
    }
    return runStep(file, step, invoke, checks, test, disposeLater);
  };
  const lazyOutputs = new Map<string, Promise<unknown>>();
  const env = environment(file, fixtures, modules, disposeLater, (id) => {
    let output = lazyOutputs.get(id);
    if (!output) {
      output = execute(lazy.get(id)!);
      lazyOutputs.set(id, output);
    }
    return output;
  });

  const errors: Array<unknown> = [];
  try {
    for (const step of spec.steps) {
      const output = await execute(step);
      if (step.id !== undefined) env.outputs.set(step.id, output);
    }
  } catch (error) {
    errors.push(error);
  }

  for (const dispose of [...disposals.values()].reverse()) {
    try {
      await dispose();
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

/**
 * The step's call, with its params merged into the file's defaults, then its
 * call's: a function gets `args` spread, and a `Step` gets the context and
 * every param.
 */
async function prepare(
  step: ParsedStep,
  defaults: ParsedDefaults,
  env: Env,
  modules: Modules,
  test: TestContext,
): Promise<() => unknown> {
  const { file } = env;
  const ref = step.call ?? defaults.call;
  const callDefaults = ref && defaults.calls.get(refKey(ref));
  const sources: Array<{ expr: Expr; params: Record<string, unknown> }> = [];
  for (const input of [defaults, callDefaults, step]) {
    const expr = input?.params;
    if (!expr) continue;
    const params = await evaluate(expr, env);
    if (!isPlainObject(params)) {
      return fail(file, "params", expr.location, "params must be a map");
    }
    sources.push({ expr, params });
  }
  const params = sources.reduce<Record<string, unknown>>(
    (base, source) => merge(base, source.params) as Record<string, unknown>,
    {},
  );
  /** Where `key` is written: in the last source that sets it. */
  const locate = (key: string): Location => {
    const { expr } = sources.findLast(({ params }) =>
      Object.hasOwn(params, key),
    )!;
    return (
      (expr.kind === "map" && expr.entries.get(key)?.location) || expr.location
    );
  };

  const target = ref && modules[ref.module]?.[ref.export];
  const name = ref && `${ref.module}#${ref.export}`;
  if (typeof target === "function") {
    const extra = Object.keys(params).find((key) => key !== "args");
    if (extra !== undefined) {
      const message = `${name} is a function, so it takes args, not ${extra}`;
      return fail(file, "params", locate(extra), message);
    }
    if (!Object.hasOwn(params, "args")) return () => target();
    const { args } = params;
    if (!Array.isArray(args)) {
      return fail(file, "args", locate("args"), "args must be a list");
    }
    return () => target(...args);
  }
  if (typeof (target as Partial<Step> | undefined)?.run === "function") {
    return () => (target as Step).run(test, params);
  }
  return fail(
    file,
    step.id ?? "step",
    step.location,
    ref
      ? `${name} is neither a function nor an object with a run method`
      : "this step has no call, and there's no default",
  );
}

function fail(
  file: string,
  label: string,
  location: Location,
  message: string,
): Promise<never> {
  return at(file, label, location, async () => {
    throw new TypeError(message);
  });
}

/** `over` on top of `base`, combining plain objects at every level. */
function merge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over;
  const keys = new Set([...Object.keys(base), ...Object.keys(over)]);
  return Object.fromEntries(
    [...keys].map((key) => [
      key,
      !Object.hasOwn(over, key)
        ? base[key]
        : Object.hasOwn(base, key)
          ? merge(base[key], over[key])
          : over[key],
    ]),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The step's output: what the call returned, or what it threw if expected.
 * A `todo` expectation must not hold; its step has no output if the call
 * returned where a throw was expected, or the other way around.
 */
async function runStep(
  file: string,
  step: ParsedStep,
  invoke: () => unknown,
  checks: Checks,
  test: TestContext,
  disposeLater: DisposeLater,
): Promise<unknown> {
  const { expect } = step;
  const throws = expect?.throws;
  const outcome = await at(file, step.id ?? "step", step.location, async () => {
    try {
      const value = await invoke();
      disposeLater(value);
      return { ok: true, value };
    } catch (error) {
      if (isSkip(error) || (throws === undefined && !expect?.todo)) throw error;
      return { ok: false, value: error };
    }
  });
  if (!expect) return outcome.value;

  const check = () =>
    at(file, "expect", expect.location, async () => {
      if (throws !== undefined) return checkThrow(outcome, throws, test);
      if (!outcome.ok) throw outcome.value;
      for (const [kind, expected] of checks) {
        if (kind === "equal") test.expect(outcome.value).toEqual(expected);
        else test.expect(outcome.value).toMatchObject(expected as object);
      }
    });
  if (!expect.todo) {
    await check();
    return outcome.value;
  }

  try {
    await check();
  } catch (error) {
    const { line, column } = expect.todo;
    await test.annotate(`${line}:${column}: ${firstLine(error)}`, "todo");
    if (outcome.ok === (throws === undefined)) return outcome.value;
    return new NoOutput(outcome.ok ? "it didn't throw" : "it threw");
  }
  return at(file, "todo", expect.todo, async () => {
    throw new Error("this expectation holds now, so remove todo");
  });
}

/** What a `todo` step gives later steps when it has no output. */
class NoOutput {
  constructor(readonly reason: string) {}
}

function firstLine(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message ?? error;
  return String(message).split("\n")[0];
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
  /** A lazy step's output, from running it the first time it's needed. */
  lazy(id: string): Promise<unknown>;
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
      let value = env.outputs.has(expr.id)
        ? env.outputs.get(expr.id)
        : await env.lazy(expr.id);
      if (value instanceof NoOutput) {
        const message = `${expr.id} has no output: ${value.reason}, and its expect is todo`;
        return at(env.file, "from", expr.location, async () => {
          throw new TypeError(message);
        });
      }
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
  disposeLater: DisposeLater,
  lazy: (id: string) => Promise<unknown>,
): Env {
  const instances = new Map<ExprFactory, Promise<unknown>>();

  const create = async (expr: ExprFactory): Promise<unknown> => {
    const args = await evaluateList(expr.args, env, "factory args", true);
    return at(file, "factory", expr.location, async () => {
      const instance = await lookup(modules, expr.func)(...args);
      if (instance === null || instance === undefined) return instance;
      if (!disposeLater(instance)) {
        const { module, export: name } = expr.func;
        throw new TypeError(
          `${module}#${name} returned neither a Disposable nor an AsyncDisposable`,
        );
      }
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
    lazy,
  };
  return env;
}

/** Whether `error` is what `context.skip()` throws to stop a test. */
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
