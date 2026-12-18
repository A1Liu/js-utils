import {
  isAlias,
  isCollection,
  LineCounter,
  parseDocument,
  type Document,
  type Node,
} from "yaml";
import { z } from "zod";
import { factoryTag, fixtureTag, resolveFixtures } from "./fixtures.js";

/** `path#export`; the export defaults to `default`. */
export interface ModuleRef {
  module: string;
  export: string;
}

export type CompiledRunner =
  | { kind: "call"; ref: ModuleRef; args: Array<unknown> }
  | { kind: "runner"; ref: ModuleRef; params: unknown };

/** 1-based, as editors and stack traces count. */
export interface Location {
  line: number;
  column: number;
}

export type CompiledVerifier = (
  | { kind: "equal" | "match"; expected: unknown }
  | { kind: "throws"; expected: ExpectedThrow }
  | { kind: "custom"; ref: ModuleRef; expected: unknown }
) & { location?: Location };

export type ExpectedThrow = true | { message?: string; name?: string };

export interface CompiledTest {
  name: string;
  mode: "run" | "skip" | "only" | "fails";
  env: Record<string, string | null>;
  runner: CompiledRunner;
  verify: Array<CompiledVerifier>;
  location?: Location;
}

export interface CompiledFile {
  tests: Array<CompiledTest>;
  /** Every module the tests reference, in first-use order. */
  modules: Array<string>;
}

const Ref = z.string().min(1);

const EnvValue = z
  .string({ invalid_type_error: "env values are strings or null; quote it" })
  .nullable();
const Env = z.record(z.string(), EnvValue);

const Invocation = {
  runner: Ref.optional(),
  params: z.unknown().optional(),
  call: Ref.optional(),
  args: z.array(z.unknown()).optional(),
  env: Env.optional(),
};

const ExpectedThrowSchema = z.union([
  z.literal(true),
  z.string().transform((message) => ({ message })),
  z.object({ message: z.string(), name: z.string() }).partial().strict(),
]);

const VerifierSchema = z
  .record(z.string(), z.unknown())
  .refine((entry) => {
    const keys = Object.keys(entry);
    return keys.length === 1 && ["equal", "match", "throws"].includes(keys[0])
      ? true
      : keys.includes("verifier") &&
          keys.every((key) => key === "verifier" || key === "expected");
  }, "a verifier is one of {equal}, {match}, {throws}, or {verifier, expected}")
  .pipe(
    z.union([
      z
        .object({ equal: z.unknown() })
        .strict()
        .transform((entry) => ({
          kind: "equal" as const,
          expected: entry.equal,
        })),
      z
        .object({ match: z.unknown() })
        .strict()
        .transform((entry) => ({
          kind: "match" as const,
          expected: entry.match,
        })),
      z
        .object({ throws: ExpectedThrowSchema })
        .strict()
        .transform((entry) => ({
          kind: "throws" as const,
          expected: entry.throws,
        })),
      z
        .object({ verifier: Ref, expected: z.unknown().optional() })
        .strict()
        .transform((entry) => ({ kind: "custom" as const, ...entry })),
    ]),
  );

const TestSchema = z
  .object({
    name: z.string().min(1),
    ...Invocation,
    verify: z.array(VerifierSchema).default([]),
    skip: z.boolean().optional(),
    only: z.boolean().optional(),
    fails: z.boolean().optional(),
  })
  .strict();

const FileSchema = z
  .object({
    ...Invocation,
    fixtures: z.record(z.string(), z.unknown()).optional(),
    tests: z.array(TestSchema).min(1),
  })
  .strict();

export class YamlTestsError extends Error {
  override name = "YamlTestsError";
}

/** Parses and checks a `*.test.yaml` source into what the runtime runs. */
export function compileYamlTests(source: string, file: string): CompiledFile {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, {
    merge: true,
    lineCounter,
    customTags: [fixtureTag, factoryTag],
  });
  if (doc.errors.length > 0) {
    throw new YamlTestsError(`${file}: ${doc.errors[0].message}`);
  }

  const modules = new Set<string>();
  const ref = (text: string): ModuleRef => {
    const parsed = parseRef(text);
    modules.add(parsed.module);
    return parsed;
  };
  const position = (node: Node): Location | undefined => {
    if (node.range === undefined || node.range === null) return undefined;
    const { line, col } = lineCounter.linePos(node.range[0]);
    return { line, column: col };
  };

  resolveFixtures(doc, {
    ref,
    locate: position,
    fail: (node, message) => {
      const at = position(node);
      throw new YamlTestsError(
        at
          ? `${file}:${at.line}:${at.column}: ${message}`
          : `${file}: ${message}`,
      );
    },
  });

  const parsed = FileSchema.safeParse(doc.toJS());
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new YamlTestsError(`${file} is malformed:\n${issues}`);
  }

  const { tests, ...defaults } = parsed.data;
  const ensureOneOf = (
    where: string,
    scope: { runner?: string; call?: string },
  ) => {
    if (scope.runner !== undefined && scope.call !== undefined) {
      throw new YamlTestsError(`${file}: ${where} sets both runner and call`);
    }
  };
  ensureOneOf("the file", defaults);

  const compiled = tests.map((test, index): CompiledTest => {
    const where = `tests.${index} (${test.name})`;
    ensureOneOf(where, test);

    const inherits = test.runner === undefined && test.call === undefined;
    const { runner, call, params, args } = inherits
      ? {
          ...defaults,
          params: "params" in test ? test.params : defaults.params,
          args: "args" in test ? test.args : defaults.args,
        }
      : test;

    let compiledRunner: CompiledRunner;
    if (runner !== undefined) {
      if (args !== undefined) {
        throw new YamlTestsError(
          `${file}: ${where} uses a runner, so it takes params, not args`,
        );
      }
      compiledRunner = { kind: "runner", ref: ref(runner), params };
    } else if (call !== undefined) {
      if (params !== undefined) {
        throw new YamlTestsError(
          `${file}: ${where} uses call, so it takes args, not params`,
        );
      }
      compiledRunner = { kind: "call", ref: ref(call), args: args ?? [] };
    } else {
      throw new YamlTestsError(
        `${file}: ${where} has neither a runner nor a call`,
      );
    }

    const modes = (["skip", "only", "fails"] as const).filter(
      (mode) => test[mode],
    );
    if (modes.length > 1) {
      throw new YamlTestsError(
        `${file}: ${where} sets more than one of ${modes.join(", ")}`,
      );
    }

    const location = locate(doc, lineCounter, ["tests", index]);
    return {
      name: test.name,
      location,
      mode: modes[0] ?? "run",
      env: { ...defaults.env, ...test.env },
      runner: compiledRunner,
      verify: test.verify.map(
        (entry, entryIndex): CompiledVerifier => ({
          ...(entry.kind === "custom"
            ? {
                kind: "custom",
                ref: ref(entry.verifier),
                expected: entry.expected,
              }
            : entry),
          location:
            locate(doc, lineCounter, ["tests", index, "verify", entryIndex]) ??
            location,
        }),
      ),
    };
  });

  return { tests: compiled, modules: [...modules] };
}

/**
 * `path#export`, split at the last `#` when an identifier follows it, so
 * `#subpath` imports and `#` in paths still work. The export defaults to
 * `default`.
 */
export function parseRef(text: string): ModuleRef {
  const match = /^(.+)#([A-Za-z_$][\w$]*)$/.exec(text);
  return match
    ? { module: match[1], export: match[2] }
    : { module: text, export: "default" };
}

/** Where the node at `path` starts; undefined when a merge key supplied it. */
function locate(
  doc: Document,
  lineCounter: LineCounter,
  path: Array<string | number>,
): Location | undefined {
  let node: unknown = doc.contents;
  for (const key of path) {
    if (isAlias(node)) node = node.resolve(doc);
    if (!isCollection(node)) return undefined;
    node = node.get(key, true);
  }
  if (isAlias(node)) node = node.resolve(doc);

  const start = (node as { range?: [number, number, number] } | undefined)
    ?.range?.[0];
  if (start === undefined) return undefined;
  const { line, col } = lineCounter.linePos(start);
  return { line, column: col };
}
