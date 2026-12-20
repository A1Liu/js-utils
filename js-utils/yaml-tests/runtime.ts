import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import stringify from "fast-json-stable-stringify";
import { test, type TestContext } from "vitest";
import type { Expr, ExprCall } from "./expr.js";
import {
  parseYamlTests,
  type ExpectedThrow,
  type Location,
  type ModuleRef,
  refKey,
  type ParsedInput,
  type ParsedFile,
  type ParsedStep,
  type ParsedTest,
} from "./parse.js";
import { insertCallerFrame } from "./stack.js";
import type { Step } from "./types.js";

type Modules = Record<string, Record<string, unknown>>;

/** Queues `value`'s disposal, once, and returns whether it's disposable. */
type DisposeLater = (value: unknown) => boolean;

const CHECKS = ["equal", "match", "arrayEqualsUnordered"] as const;

type Checks = Array<[(typeof CHECKS)[number], unknown]>;

export function defineYamlTests(file: string, modules: Modules): void {
  const parsed = parseYamlTests(readFileSync(file, "utf8"), file);
  const concurrent = parsed.concurrency > 1;
  const order = concurrent ? test.concurrent : test.sequential;
  const slot = concurrent ? limiter(parsed.concurrency) : undefined;
  for (const spec of parsed.tests) {
    const register = spec.mode === "run" ? order : order[spec.mode];
    register(spec.name, (context) => {
      const run = () => runTest(file, spec, parsed, modules, context);
      return slot ? slot(run, context.signal) : run();
    });
  }
}

/**
 * Runs at most `max` of the calls it's given at once, the rest in turn, since
 * vitest's own limit is for every file. A call gives up its place, or its turn,
 * when its test's `signal` aborts, as vitest does on a timeout, so one test
 * that never finishes doesn't hold up the rest.
 */
function limiter(max: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  const wait = (signal: AbortSignal) =>
    new Promise<void>((start, stop) => {
      const take = () => {
        signal.removeEventListener("abort", cancel);
        start();
      };
      const cancel = () => {
        waiting.splice(waiting.indexOf(take), 1);
        stop(signal.reason);
      };
      waiting.push(take);
      signal.addEventListener("abort", cancel, { once: true });
    });

  return async <T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    if (running < max) running += 1;
    else await wait(signal);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      // A waiting call takes this one's place rather than its count.
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      return await run();
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  };
}

/**
 * Runs one parsed test, throwing what fails it. A fixture is evaluated the
 * first time the test uses it.
 */
export async function runTest(
  file: string,
  spec: ParsedTest,
  {
    fixtures,
    defaults,
    concurrency,
  }: Pick<ParsedFile, "fixtures" | "defaults" | "concurrency">,
  modules: Modules,
  test: TestContext,
): Promise<void> {
  // Tests that run at once don't set env, and restoring one's snapshot would
  // undo what the others write.
  const restoreEnv = concurrency > 1 ? () => {} : applyEnv(spec.env);
  const disposals = new Map<unknown, () => unknown>();
  const disposeLater: DisposeLater = (value) => {
    const dispose = disposerOf(value);
    if (dispose && !disposals.has(value)) disposals.set(value, dispose);
    return dispose !== undefined;
  };
  const execute = async (
    step: ParsedStep,
    testDefaults = defaults.tests,
  ): Promise<unknown> => {
    const invoke = await prepare(
      step,
      [testDefaults, defaults.calls],
      env,
      modules,
      test,
    );
    const checks: Checks = [];
    for (const kind of CHECKS) {
      const expr = step.expect?.[kind];
      if (expr) checks.push([kind, await evaluate(expr, env)]);
    }
    return runStep(file, step, invoke, checks, test, disposeLater);
  };
  // A fixture's `!call` gets its call's defaults, but not `defaults.tests`,
  // so `tests: { params: { db: !from db } }` can't hand `db` to itself.
  const testFixtures = new Map([...fixtures, ...spec.overrides]);
  const env = environment(file, testFixtures, ({ step }) =>
    execute(
      { ...step, id: "call" },
      { uses: [], location: defaults.tests.location },
    ),
  );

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
 * The step's call, with its params merged into `testDefaults`, then its
 * call's defaults: a function gets `args` spread, and a `Step` gets the
 * context and every param.
 */
async function prepare(
  step: ParsedStep,
  [testDefaults, calls]: [ParsedInput, ParsedFile["defaults"]["calls"]],
  env: Env,
  modules: Modules,
  test: TestContext,
): Promise<() => unknown> {
  const { file } = env;
  const ref = step.call ?? testDefaults.call;
  const callDefaults = ref && calls.get(refKey(ref));
  const sources: Array<{ expr: Expr; params: Record<string, unknown> }> = [];
  for (const input of [testDefaults, callDefaults, step]) {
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
    const { params: schema } = target as Step;
    if (!schema) return () => (target as Step).run(test, params);
    const parsed = schema.safeParse(params);
    if (parsed.success) return () => (target as Step).run(test, parsed.data);

    const [issue] = parsed.error.issues;
    const unknown = issue.code === "unrecognized_keys";
    // Where the problem is: the param it's in, or the unknown key itself.
    const path = unknown ? [...issue.path, issue.keys?.[0]] : issue.path;
    const [key] = path;
    const where =
      typeof key === "string" && Object.hasOwn(params, key)
        ? locate(key)
        : step.location;
    const message = unknown
      ? `${name} doesn't take ${path.join(".")}`
      : `${name}: ${path.length > 0 ? `${path.join(".")}: ` : ""}${issue.message}`;
    return fail(file, "params", where, message);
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
        else if (kind === "match") {
          test.expect(outcome.value).toMatchObject(expected as object);
        } else {
          test.expect(unordered(outcome.value)).toEqual(unordered(expected));
        }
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

/** `list`'s items in a fixed order, so lists with the same items compare equal. */
function unordered(list: unknown): Array<unknown> {
  if (!Array.isArray(list)) {
    throw new TypeError(
      `arrayEqualsUnordered compares lists, not ${inspect(list)}`,
    );
  }
  return list
    .map((item) => ({ item, key: stringify(item) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ item }) => item);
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
  /** Each earlier step's output, by id. */
  outputs: Map<string, unknown>;
  /** A fixture's value, evaluated the first time it's needed. */
  fixture(name: string): Promise<unknown>;
  /** What a `!call` returns. */
  call(expr: ExprCall): Promise<unknown>;
}

/**
 * `expr` as plain data. A fixture is evaluated the first time it's referenced,
 * and every later reference in the test gets the same value.
 */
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
      for (const item of expr.items) {
        items.push(await evaluate(item, env));
      }
      return items;
    }
    case "call":
      return env.call(expr);
    case "from": {
      let value = env.outputs.has(expr.id)
        ? env.outputs.get(expr.id)
        : await env.fixture(expr.id);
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

/** Evaluates each fixture once for this test, the first time it's needed. */
function environment(
  file: string,
  fixtures: ReadonlyMap<string, Expr>,
  call: (expr: ExprCall) => Promise<unknown>,
): Env {
  const values = new Map<string, Promise<unknown>>();
  const env: Env = {
    file,
    outputs: new Map(),
    fixture: (name) => {
      let value = values.get(name);
      if (!value) {
        value = evaluate(fixtures.get(name)!, env);
        values.set(name, value);
      }
      return value;
    },
    call,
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
