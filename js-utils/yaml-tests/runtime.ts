import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { isPlainObject, mergeWith, sortBy } from "es-toolkit";
import stringify from "fast-json-stable-stringify";
import {
  err,
  errAsync,
  ok,
  okAsync,
  Result,
  ResultAsync,
  safeTry,
} from "neverthrow";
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
  parsed: Pick<ParsedFile, "fixtures" | "defaults" | "concurrent" | "env">,
  modules: Modules,
  test: TestContext,
): Promise<void> {
  const result = await testResult(file, spec, parsed, modules, test);
  if (result.isErr()) {
    // eslint-disable-next-line functional/no-throw-statements -- vitest fails or skips a test only when its function throws
    throw result.error;
  }
}

/** What fails the test, if anything, once its outputs are disposed. */
async function testResult(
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
): Promise<Result<void, unknown>> {
  const restoreEnv = concurrent ? () => {} : applyEnv(fileEnv);
  const disposals = new Map<unknown, () => unknown>();
  const disposeLater: DisposeLater = (value) => {
    const dispose = disposerOf(value);
    if (dispose && !disposals.has(value)) disposals.set(value, dispose);
    return dispose !== undefined;
  };
  const execute = (
    step: ParsedStep,
    env: Env,
    testDefaults = defaults.tests,
  ): Outcome<unknown> =>
    safeTry(async function* () {
      const invoke = yield* prepare(
        step,
        [testDefaults, defaults.calls],
        env,
        modules,
        test,
      );
      const checks: Checks = [];
      for (const kind of CHECKS) {
        const expr = step.expect?.[kind];
        if (expr) checks.push([kind, yield* evaluate(expr, env)]);
      }
      return runStep(file, step, invoke, checks, test, disposeLater);
    });
  // A fixture gets its call's defaults, but not `defaults.tests`, so
  // `tests: { params: { db: !from db } }` can't hand `db` to itself.
  const testFixtures = new Map([...fixtures, ...spec.overrides]);
  const env = environment(file, testFixtures, (fixture, env) =>
    execute(fixture, env, { location: defaults.tests.location }),
  );

  const steps = await settled(
    safeTry(async function* () {
      for (const step of spec.steps) {
        const output = yield* execute(step, env);
        if (step.id !== undefined) env.outputs.set(step.id, output);
      }
      return ok(undefined);
    }),
  );
  const errors = steps.isErr() ? [steps.error] : [];
  for (const dispose of [...disposals.values()].reverse()) {
    const disposed = await attempt(dispose);
    if (disposed.isErr()) errors.push(disposed.error);
  }
  restoreEnv();

  if (errors.length === 0) return ok(undefined);
  if (errors.length === 1) return err(errors[0]);
  return err(
    new AggregateError(errors, `${spec.name}: ${errors.length} errors`),
  );
}

/** What a step, check or call gives: its value, or what failed it. */
type Outcome<T> = ResultAsync<T, unknown>;

/** `fn`'s result, or what it threw or rejected with. */
function attempt<T>(fn: () => T): Outcome<Awaited<T>> {
  return ResultAsync.fromThrowable(
    async (): Promise<Awaited<T>> => await fn(),
    (error) => error,
  )();
}

/** `outcome`, with a rejection from a throw that escaped it as an `Err`. */
function settled<T>(outcome: Outcome<T>): Outcome<T> {
  return ResultAsync.fromPromise(outcome, (error) => error).andThen(
    (result) => result,
  );
}

/** `fn`'s result, or what it threw: for calls that check, like `expect`. */
function attemptSync<T>(fn: () => T): Result<T, unknown> {
  return Result.fromThrowable(fn, (error) => error)();
}

/**
 * The step's call, with its params merged into `testDefaults`, then its
 * call's defaults: a function gets `args` spread, and a `Step` gets the
 * context and every param.
 */
function prepare(
  step: ParsedStep,
  [testDefaults, calls]: [ParsedInput, ParsedFile["defaults"]["calls"]],
  env: Env,
  modules: Modules,
  test: TestContext,
): Outcome<() => unknown> {
  const { file } = env;
  return safeTry(async function* () {
    if (step.value) {
      const value = yield* evaluate(step.value, env);
      return ok(() => value);
    }
    const ref = step.call ?? testDefaults.call;
    const callDefaults = ref && calls.get(refKey(ref));
    const sources: Array<{ expr: Expr; params: Record<string, unknown> }> = [];
    for (const input of [testDefaults, callDefaults, step]) {
      const expr = input?.params;
      if (!expr) continue;
      const params = yield* evaluate(expr, env);
      if (!isPlainObject(params)) {
        return fail(file, "params", expr.location, "params must be a map");
      }
      sources.push({ expr, params });
    }
    const params = yield* attemptSync(() =>
      sources.reduce<Record<string, unknown>>(
        (base, source) => mergeWith(base, source.params, replaceArrays),
        {},
      ),
    );
    /** Where `key` is written: in the last source that sets it. */
    const locate = (key: string): Location => {
      const { expr } = sources.findLast(({ params }) =>
        Object.hasOwn(params, key),
      )!;
      return (
        (expr.kind === "map" && expr.entries.get(key)?.location) ||
        expr.location
      );
    };

    const { target, holder } = ref
      ? yield* resolve(modules, ref).mapErr(
          located(file, step.id ?? "step", step.location),
        )
      : { target: undefined, holder: undefined };
    const name = ref && refKey(ref);
    if (typeof target === "function") {
      const extra = Object.keys(params).find((key) => key !== "args");
      if (extra !== undefined) {
        const message = `${name} is a function, so it takes args, not ${extra}`;
        return fail(file, "params", locate(extra), message);
      }
      if (!Object.hasOwn(params, "args")) return ok(() => target.call(holder));
      const { args } = params;
      if (!Array.isArray(args)) {
        return fail(file, "args", locate("args"), "args must be a list");
      }
      return ok(() => target.apply(holder, args));
    }
    if (typeof (target as Partial<Step> | undefined)?.run === "function") {
      const { params: schema } = target as Step;
      if (!schema) return ok(() => (target as Step).run(test, params));
      const parsed = yield* attemptSync(() => schema.parse(params)).mapErr(
        located(file, "params", step.location),
      );
      return ok(() => (target as Step).run(test, parsed));
    }
    return fail(
      file,
      step.id ?? "step",
      step.location,
      ref
        ? `${name} is neither a function nor an object with a run method`
        : "this step has no call, and there's no default",
    );
  });
}

/** A `TypeError` with `message`, located at `location`. */
function fail(
  file: string,
  label: string,
  location: Location,
  message: string,
): Result<never, TypeError> {
  return err(located(file, label, location)(new TypeError(message)));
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
function runStep(
  file: string,
  step: ParsedStep,
  invoke: () => unknown,
  checks: Checks,
  test: TestContext,
  disposeLater: DisposeLater,
): Outcome<unknown> {
  const { expect = { throws: false, location: step.location } } = step;
  const { throws } = expect;
  return safeTry(async function* () {
    const outcome = await attempt(async () => {
      const value = await invoke();
      disposeLater(value);
      return value;
    });
    if (
      outcome.isErr() &&
      (isSkip(outcome.error) || (throws === false && !expect.todo))
    ) {
      return err(
        located(file, step.id ?? "step", step.location)(outcome.error),
      );
    }
    const output = outcome.isOk() ? outcome.value : outcome.error;

    const checked = attemptSync(() =>
      throws !== undefined
        ? checkThrow(outcome, throws, test)
        : outcome.andThen((value) =>
            checks.reduce<Result<void, unknown>>(
              (passed, [kind, expected]) =>
                passed.andThen(() => compare(kind, value, expected, test)),
              ok(undefined),
            ),
          ),
    )
      .andThen((result) => result)
      .mapErr(located(file, "expect", expect.location));
    if (!expect.todo) return checked.map(() => output);
    if (checked.isOk()) {
      const holds = new Error("this expectation holds now, so remove todo");
      return err(located(file, "todo", expect.todo)(holds));
    }

    const { line, column } = expect.todo;
    const note = yield* attemptSync(
      () => `${line}:${column}: ${firstLine(checked.error)}`,
    );
    yield* attempt(() => test.annotate(note, "todo"));
    if (outcome.isOk() === !throws) return ok(output);
    return ok(new NoOutput(outcome.isOk() ? "it didn't throw" : "it threw"));
  });
}

/** Whether `value` passes the `kind` check against `expected`. */
function compare(
  kind: (typeof CHECKS)[number],
  value: unknown,
  expected: unknown,
  test: TestContext,
): Result<void, unknown> {
  switch (kind) {
    case "equal":
      return attemptSync(() => test.expect(value).toEqual(expected));
    case "match":
      return attemptSync(() =>
        test.expect(value).toMatchObject(expected as object),
      );
    case "arrayEqualsUnordered":
      return Result.combine([unordered(value), unordered(expected)]).andThen(
        ([actual, wanted]) =>
          attemptSync(() => test.expect(actual).toEqual(wanted)),
      );
  }
}

/** `list`'s items in a fixed order, so lists with the same items compare equal. */
function unordered(list: unknown): Result<Array<unknown>, unknown> {
  if (!Array.isArray(list)) {
    return err(
      new TypeError(
        `arrayEqualsUnordered compares lists, not ${inspect(list)}`,
      ),
    );
  }
  return attemptSync(() => sortBy(list, [stringify]));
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
  outcome: Result<unknown, unknown>,
  expected: ExpectedThrow,
  test: TestContext,
): Result<void, unknown> {
  if (expected === false) return outcome.map(() => undefined);
  if (outcome.isOk()) {
    return err(
      new Error(
        `expected the call to throw, but it returned ${inspect(outcome.value)}`,
      ),
    );
  }
  if (expected === true) return ok(undefined);

  const error = outcome.error as { message?: unknown; name?: unknown };
  return attemptSync(() => {
    if (expected.message !== undefined) {
      test.expect(String(error?.message ?? error)).toContain(expected.message);
    }
    if (expected.name !== undefined) {
      test.expect(error?.name).toBe(expected.name);
    }
  });
}

interface Fixture extends ParsedFixture {
  id: string;
}

export interface Env {
  file: string;
  /** Each earlier step's output, by id. */
  outputs: Map<string, unknown>;
  output(id: string, location: Location): Outcome<unknown>;
}

/**
 * `expr` as plain data. A fixture is evaluated the first time it's referenced,
 * and every later reference in the test gets the same value.
 */
export function evaluate(expr: Expr, env: Env): Outcome<unknown> {
  return safeTry(async function* () {
    switch (expr.kind) {
      case "value":
        return ok(expr.value);
      case "map": {
        const entries = [];
        for (const [key, value] of expr.entries) {
          entries.push([key, yield* evaluate(value, env)]);
        }
        return ok(Object.fromEntries(entries));
      }
      case "array": {
        const items = [];
        for (const item of expr.items) {
          items.push(yield* evaluate(item, env));
        }
        return ok(items);
      }
      case "from": {
        let value = yield* env.output(expr.id, expr.location);
        if (value instanceof NoOutput) {
          const message = `${expr.id} has no output: ${value.reason}, and its expect is todo`;
          return fail(env.file, "from", expr.location, message);
        }
        for (const [index, key] of expr.path.entries()) {
          if (value === null || value === undefined) {
            const path = [expr.id, ...expr.path.slice(0, index)].join(".");
            const message = `${path} is ${value}, so it has no ${key}`;
            return fail(env.file, "from", expr.location, message);
          }
          const holder = value;
          value = yield* attemptSync(
            () => (holder as Record<string, unknown>)[key],
          ).mapErr(located(env.file, "from", expr.location));
        }
        return ok(value);
      }
    }
  });
}

function environment(
  file: string,
  fixtures: Map<string, ParsedFixture>,
  run: (fixture: Fixture, env: Env) => Outcome<unknown>,
): Env {
  const values = new Map<string, Outcome<unknown>>();
  const envFor = (reader?: Fixture): Env => {
    const outputs = new Map<string, unknown>();
    return {
      file,
      outputs,
      output: (id, location) => {
        if (outputs.has(id)) return okAsync(outputs.get(id));
        const fixture = fixtures.get(id);
        if (!fixture) {
          const message = `no earlier step or fixture has id ${id}`;
          return errAsync(
            located(file, "from", location)(new TypeError(message)),
          );
        }
        if (reader && fixture.ordinal >= reader.ordinal) {
          const message = `fixture ${reader.id} can only use the fixtures above it, not ${id}`;
          return errAsync(
            located(file, "from", location)(new TypeError(message)),
          );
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
): Result<{ target: unknown; holder: unknown }, unknown> {
  let holder: unknown;
  let target: unknown = modules[module]?.[name];
  let path = `${module}#${name}`;
  for (const property of properties) {
    if (target == null) {
      return err(
        new TypeError(`${path} is ${target}, so it has no ${property}`),
      );
    }
    holder = target;
    const read = attemptSync(
      () => (holder as Record<string, unknown>)[property],
    );
    if (read.isErr()) return err(read.error);
    target = read.value;
    path += `.${property}`;
  }
  if (properties.length > 0 && target === undefined) {
    return err(new TypeError(`${path} is undefined`));
  }
  return ok({ target, holder });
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

/** Adds the YAML location to `error`'s stack, and gives `error` back. */
function located(
  file: string,
  label: string,
  location: Location,
): <E>(error: E) => E {
  return (error) => {
    if (error instanceof Error && error.stack) {
      const frame = `    at ${label} (${file}:${location.line}:${location.column})`;
      const stack = insertCallerFrame(error.stack, frame, self);
      attemptSync(() => (error.stack = stack));
    }
    return error;
  };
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
