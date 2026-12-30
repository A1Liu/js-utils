import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { isPlainObject, mergeWith, sortBy } from "es-toolkit";
import {
  equals,
  getObjectSubset,
  iterableEquality,
  subsetEquality,
} from "@vitest/expect";
import stringify from "fast-json-stable-stringify";
import { err, ok, Result, ResultAsync } from "neverthrow";
import { beforeAll, test, type TestContext } from "vitest";
import type { Expr, ModuleRef, ParsedFixture } from "./expr.js";
import {
  parseYamlTests,
  type ExpectedThrow,
  type Location,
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
  if (parsed.concurrent) beforeAll(() => applyEnv(parsed.env));
  for (const spec of parsed.tests) {
    const options = {
      concurrent: parsed.concurrent,
      skip: spec.mode === "skip",
      only: spec.mode === "only",
    };
    test(spec.name, options, (context) =>
      runTest(file, spec, parsed, modules, context),
    );
  }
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
    concurrent,
    env: fileEnv,
  }: Pick<ParsedFile, "fixtures" | "defaults" | "concurrent" | "env">,
  modules: Modules,
  test: TestContext,
): Promise<void> {
  const restoreEnv = concurrent ? () => {} : applyEnv(fileEnv);
  const disposals = new Map<unknown, () => unknown>();
  const disposeLater: DisposeLater = (value) => {
    const dispose = disposerOf(value);
    if (dispose && !disposals.has(value)) disposals.set(value, dispose);
    return dispose !== undefined;
  };
  const execute = async (
    step: ParsedStep,
    env: Env,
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
  // A fixture gets its call's defaults, but not `defaults.tests`, so
  // `tests: { params: { db: !from db } }` can't hand `db` to itself.
  const testFixtures = new Map([...fixtures, ...spec.overrides]);
  const env = environment(file, testFixtures, (fixture, env) =>
    execute(fixture, env, { location: defaults.tests.location }),
  );

  const errors: Array<unknown> = [];
  try {
    for (const step of spec.steps) {
      const output = await execute(step, env);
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
  if (step.value) {
    const value = await evaluate(step.value, env);
    return () => value;
  }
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
    (base, source) => mergeWith(base, source.params, replaceArrays),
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

  const { target, holder } = ref
    ? await at(file, step.id ?? "step", step.location, async () =>
        resolve(modules, ref),
      )
    : {};
  const name = ref && refKey(ref);
  if (typeof target === "function") {
    const extra = Object.keys(params).find((key) => key !== "args");
    if (extra !== undefined) {
      const message = `${name} is a function, so it takes args, not ${extra}`;
      return fail(file, "params", locate(extra), message);
    }
    if (!Object.hasOwn(params, "args")) return () => target.call(holder);
    const { args } = params;
    if (!Array.isArray(args)) {
      return fail(file, "args", locate("args"), "args must be a list");
    }
    return () => target.apply(holder, args);
  }
  if (typeof (target as Partial<Step> | undefined)?.run === "function") {
    const { params: schema } = target as Step;
    if (!schema) return () => (target as Step).run(test, params);
    const parsed = await at(file, "params", step.location, async () =>
      schema.parse(params),
    );
    return () => (target as Step).run(test, parsed);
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

function replaceArrays(base: unknown, over: unknown): unknown {
  if (Array.isArray(over)) return over;
  if (Array.isArray(base) && isPlainObject(over)) {
    return mergeWith({}, over, replaceArrays);
  }
  return undefined;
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
  const { expect = { throws: false, location: step.location } } = step;
  const { throws } = expect;
  const outcome = await attempt(async () => {
    const value = await invoke();
    disposeLater(value);
    return value;
  });
  if (
    outcome.isErr() &&
    (isSkip(outcome.error) || (throws === false && !expect.todo))
  ) {
    throw located(file, step.id ?? "step", step.location, outcome.error);
  }
  const output = outcome.isOk() ? outcome.value : outcome.error;

  const checked = await at(file, "expect", expect.location, async () =>
    throws === undefined
      ? outcome.andThen((value) => checkValue(value, checks))
      : checkThrow(outcome, throws),
  );
  if (!expect.todo) {
    if (checked.isErr()) {
      throw located(file, "expect", expect.location, checked.error);
    }
    return output;
  }

  if (checked.isOk()) {
    const holds = new Error("this expectation holds now, so remove todo");
    throw located(file, "todo", expect.todo, holds);
  }
  const { line, column } = expect.todo;
  await test.annotate(`${line}:${column}: ${firstLine(checked.error)}`, "todo");
  if (outcome.isOk() === !throws) return output;
  return new NoOutput(outcome.isOk() ? "it didn't throw" : "it threw");
}

/** What `fn` returned, or what it threw or rejected with. */
function attempt<T>(fn: () => T): ResultAsync<Awaited<T>, unknown> {
  return ResultAsync.fromThrowable(
    async (): Promise<Awaited<T>> => await fn(),
    (error) => error,
  )();
}

/** A check that failed, shown with a diff of `actual` against `expected`. */
class CheckFailed extends Error {
  override name = "AssertionError";
  readonly showDiff = true;

  constructor(
    message: string,
    readonly actual: unknown,
    readonly expected: unknown,
  ) {
    super(message);
  }
}

/** The first of `checks` that `value` fails, if any. */
function checkValue(value: unknown, checks: Checks): Result<void, Error> {
  return checks.reduce<Result<void, Error>>(
    (passed, [kind, expected]) =>
      passed.andThen(() => check(kind, value, expected)),
    ok(undefined),
  );
}

function check(
  kind: (typeof CHECKS)[number],
  value: unknown,
  expected: unknown,
): Result<void, Error> {
  switch (kind) {
    case "equal":
      return deepEqual(value, expected);
    case "match": {
      if (equals(value, expected, [iterableEquality, subsetEquality])) {
        return ok(undefined);
      }
      const { subset } = getObjectSubset(value, expected, []);
      const message = `expected ${inspect(value)} to match object ${inspect(expected)}`;
      return err(new CheckFailed(message, subset, expected));
    }
    case "arrayEqualsUnordered":
      return Result.combine([unordered(value), unordered(expected)]).andThen(
        ([actual, wanted]) => deepEqual(actual, wanted),
      );
  }
}

function deepEqual(value: unknown, expected: unknown): Result<void, Error> {
  if (equals(value, expected, [iterableEquality])) return ok(undefined);
  const message = `expected ${inspect(value)} to deeply equal ${inspect(expected)}`;
  return err(new CheckFailed(message, value, expected));
}

/** `list`'s items in a fixed order, so lists with the same items compare equal. */
function unordered(list: unknown): Result<Array<unknown>, Error> {
  if (!Array.isArray(list)) {
    const message = `arrayEqualsUnordered compares lists, not ${inspect(list)}`;
    return err(new TypeError(message));
  }
  return ok(sortBy(list, [stringify]));
}

/** What a `todo` step gives later steps when it has no output. */
class NoOutput {
  constructor(readonly reason: string) {}
}

function firstLine(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message ?? error;
  return String(message).split("\n")[0];
}

/** Whether `outcome` threw as `expected` says; what it threw if it shouldn't have. */
function checkThrow(
  outcome: Result<unknown, unknown>,
  expected: ExpectedThrow,
): Result<void, unknown> {
  if (expected === false) return outcome.map(() => undefined);
  if (outcome.isOk()) {
    const message = `expected the call to throw, but it returned ${inspect(outcome.value)}`;
    return err(new Error(message));
  }
  if (expected === true) return ok(undefined);

  const error = outcome.error as { message?: unknown; name?: unknown } | null;
  const message = String(error?.message ?? error);
  if (expected.message !== undefined && !message.includes(expected.message)) {
    const text = `expected ${inspect(message)} to contain ${inspect(expected.message)}`;
    return err(new CheckFailed(text, message, expected.message));
  }
  if (expected.name !== undefined && error?.name !== expected.name) {
    const text = `expected ${inspect(error?.name)} to be ${inspect(expected.name)}`;
    return err(new CheckFailed(text, error?.name, expected.name));
  }
  return ok(undefined);
}

interface Fixture extends ParsedFixture {
  id: string;
}

export interface Env {
  file: string;
  /** Each earlier step's output, by id. */
  outputs: Map<string, unknown>;
  output(id: string, location: Location): Promise<unknown>;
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
    case "from": {
      let value = await env.output(expr.id, expr.location);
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

function environment(
  file: string,
  fixtures: Map<string, ParsedFixture>,
  run: (fixture: Fixture, env: Env) => Promise<unknown>,
): Env {
  const values = new Map<string, Promise<unknown>>();
  const envFor = (reader?: Fixture): Env => {
    const outputs = new Map<string, unknown>();
    return {
      file,
      outputs,
      output: async (id, location) => {
        if (outputs.has(id)) return outputs.get(id);
        const fixture = fixtures.get(id);
        if (!fixture) {
          const message = `no earlier step or fixture has id ${id}`;
          return fail(file, "from", location, message);
        }
        if (reader && fixture.ordinal >= reader.ordinal) {
          const message = `fixture ${reader.id} can only use the fixtures above it, not ${id}`;
          return fail(file, "from", location, message);
        }
        let value = values.get(id);
        if (!value) {
          const named = { ...fixture, id };
          value = run(named, envFor(named));
          values.set(id, value);
        }
        return value;
      },
    };
  };
  return envFor();
}

/** Whether `error` is what `context.skip()` throws to stop a test. */
function isSkip(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "VITEST_PENDING";
}

/** `ref`'s target, and the value it was read off, as a method's `this`. */
function resolve(
  modules: Modules,
  { module, export: name, properties }: ModuleRef,
): { target: unknown; holder: unknown } {
  let holder: unknown;
  let target: unknown = modules[module]?.[name];
  let path = `${module}#${name}`;
  for (const property of properties) {
    if (target == null) {
      throw new TypeError(`${path} is ${target}, so it has no ${property}`);
    }
    holder = target;
    target = (holder as Record<string, unknown>)[property];
    path += `.${property}`;
  }
  if (properties.length > 0 && target === undefined) {
    throw new TypeError(`${path} is undefined`);
  }
  return { target, holder };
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
    throw located(file, label, location, error);
  }
}

/** `error`, with the YAML location added to its stack. */
function located<E>(
  file: string,
  label: string,
  location: Location,
  error: E,
): E {
  if (error instanceof Error && error.stack) {
    const frame = `    at ${label} (${file}:${location.line}:${location.column})`;
    error.stack = insertCallerFrame(error.stack, frame, self);
  }
  return error;
}

/** Restores the whole env, so writes a step makes are undone too. */
function applyEnv(env: ParsedFile["env"]): () => void {
  const snapshot = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) delete process.env[key];
    }
    Object.assign(process.env, snapshot);
  };
}
