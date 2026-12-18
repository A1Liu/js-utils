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
    const outcome = await at(file, "run", spec.location, () =>
      run(spec, modules, context),
    );
    const verifyContext: VerifyContext = { ...context, outcome };
    for (const verifier of spec.verify) {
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
