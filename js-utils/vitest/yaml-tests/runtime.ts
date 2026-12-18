// What a compiled `*.test.yaml` module calls to register its tests. It reads
// and parses the YAML file itself, as the plugin did, so values keep their exact types and
// failures can point at YAML lines.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { test, type TestContext } from "vitest";
import {
  compileYamlTests,
  type CompiledTest,
  type CompiledVerifier,
  type ExpectedThrow,
  type Location,
  type ModuleRef,
} from "./compile.js";
import { FactoryCall } from "./fixtures.js";
import { insertCallerFrame } from "./stack.js";
import type { RunOutcome, VerifyContext, YamlTestContext } from "./types.js";

type Modules = Record<string, Record<string, unknown>>;

export function defineYamlTests(file: string, modules: Modules): void {
  const source = readFileSync(file, "utf8");
  for (const spec of compileYamlTests(source, file).tests) {
    const register =
      spec.mode === "run" ? test.sequential : test.sequential[spec.mode];
    register(spec.name, (context) => runTest(file, spec, modules, context));
  }
}

async function runTest(
  file: string,
  spec: CompiledTest,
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
    const live = await callFactories(file, spec, modules, context);
    const outcome = await at(file, "run", live.location, () =>
      run(live, modules, context),
    );
    const verifyContext: VerifyContext = { ...context, outcome };
    for (const verifier of live.verify) {
      await at(file, verifier.kind, verifier.location, () =>
        verify(verifier, modules, verifyContext),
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

/**
 * `spec` with each `!factory` called once for this test. Its instance is
 * disposed with the test's cleanups.
 */
async function callFactories(
  file: string,
  spec: CompiledTest,
  modules: Modules,
  context: YamlTestContext,
): Promise<CompiledTest> {
  const instances = new Map<FactoryCall, Promise<unknown>>();

  const create = async (factory: FactoryCall): Promise<unknown> => {
    const args = (await live(factory.args)) as Array<unknown>;
    return at(file, "factory", factory.location, async () => {
      const instance = await lookup(modules, factory.ref)(...args);
      const dispose = disposerOf(instance);
      if (!dispose) {
        const { module, export: name } = factory.ref;
        throw new TypeError(
          `${module}#${name} returned neither a Disposable nor an AsyncDisposable`,
        );
      }
      context.onCleanup(dispose);
      return instance;
    });
  };

  const live = async (value: unknown): Promise<unknown> => {
    if (value instanceof FactoryCall) {
      let instance = instances.get(value);
      if (!instance) {
        instance = create(value);
        instances.set(value, instance);
      }
      return instance;
    }
    if (Array.isArray(value)) {
      const items = [];
      for (const item of value) items.push(await live(item));
      return items;
    }
    if (isPlainObject(value)) {
      const entries = [];
      for (const [key, item] of Object.entries(value)) {
        entries.push([key, await live(item)]);
      }
      return Object.fromEntries(entries);
    }
    return value;
  };

  const runner =
    spec.runner.kind === "call"
      ? {
          ...spec.runner,
          args: (await live(spec.runner.args)) as Array<unknown>,
        }
      : { ...spec.runner, params: await live(spec.runner.params) };
  const verify: Array<CompiledVerifier> = [];
  for (const verifier of spec.verify) {
    verify.push(
      verifier.kind === "throws"
        ? verifier
        : { ...verifier, expected: await live(verifier.expected) },
    );
  }
  return { ...spec, runner, verify };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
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

async function run(
  spec: CompiledTest,
  modules: Modules,
  context: YamlTestContext,
): Promise<RunOutcome> {
  const { runner } = spec;
  const fn = lookup(modules, runner.ref);
  try {
    const value =
      runner.kind === "call"
        ? await fn(...runner.args)
        : await fn(runner.params, context);
    return { ok: true, value };
  } catch (error) {
    if (!spec.verify.some((verifier) => verifier.kind === "throws")) {
      throw error;
    }
    return { ok: false, error };
  }
}

async function verify(
  verifier: CompiledVerifier,
  modules: Modules,
  context: VerifyContext,
): Promise<void> {
  const { expect } = context.test;
  const { outcome } = context;

  switch (verifier.kind) {
    case "equal":
      expect(valueOf(outcome)).toEqual(verifier.expected);
      return;
    case "match":
      expect(valueOf(outcome)).toMatchObject(verifier.expected as object);
      return;
    case "throws":
      checkThrow(outcome, verifier.expected, context);
      return;
    case "custom":
      await lookup(modules, verifier.ref)(verifier.expected, context);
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
