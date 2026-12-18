import { LineCounter, parseDocument } from "yaml";
import { z } from "zod";
import {
  buildExpr,
  exprAt,
  factoryTag,
  fixtureTag,
  staticValue,
  type Expr,
  type Location,
  type ModuleRef,
} from "./expr.js";

export type { Location, ModuleRef } from "./expr.js";

export type ParsedRunner =
  | { kind: "call"; ref: ModuleRef; args: Expr }
  | { kind: "runner"; ref: ModuleRef; params: Expr | undefined };

export type ParsedVerifier = (
  | { kind: "equal" | "match"; expected: Expr }
  | { kind: "throws"; expected: ExpectedThrow }
  | { kind: "custom"; ref: ModuleRef; expected: Expr | undefined }
) & { location: Location };

export type ExpectedThrow = true | { message?: string; name?: string };

export interface ParsedTest {
  name: string;
  mode: "run" | "skip" | "only" | "fails";
  env: Record<string, string | null>;
  runner: ParsedRunner;
  verify: Array<ParsedVerifier>;
  location: Location;
}

export interface ParsedFile {
  tests: Array<ParsedTest>;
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

/**
 * Parses a `*.test.yaml` source into tests whose inputs and expectations are
 * expressions for the runtime to evaluate, and checks its shape.
 */
export function parseYamlTests(source: string, file: string): ParsedFile {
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

  const root = buildExpr(doc, lineCounter, {
    ref,
    fail: (at, message) => {
      throw new YamlTestsError(`${file}:${at.line}:${at.column}: ${message}`);
    },
  });

  const parsed = FileSchema.safeParse(staticValue(root));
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

  const parsedTests = tests.map((test, index): ParsedTest => {
    const where = `tests.${index} (${test.name})`;
    ensureOneOf(where, test);

    const path = ["tests", index];
    const location = exprAt(root, path)!.location;
    const inherits = test.runner === undefined && test.call === undefined;
    const { runner, call } = inherits ? defaults : test;
    const input = (name: "args" | "params"): Expr | undefined =>
      exprAt(root, !inherits || name in test ? [...path, name] : [name]);
    const args = input("args");
    const params = input("params");

    let parsedRunner: ParsedRunner;
    if (runner !== undefined) {
      if (args !== undefined) {
        throw new YamlTestsError(
          `${file}: ${where} uses a runner, so it takes params, not args`,
        );
      }
      parsedRunner = { kind: "runner", ref: ref(runner), params };
    } else if (call !== undefined) {
      if (params !== undefined) {
        throw new YamlTestsError(
          `${file}: ${where} uses call, so it takes args, not params`,
        );
      }
      parsedRunner = {
        kind: "call",
        ref: ref(call),
        args: args ?? { kind: "array", items: [], location },
      };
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

    return {
      name: test.name,
      location,
      mode: modes[0] ?? "run",
      env: { ...defaults.env, ...test.env },
      runner: parsedRunner,
      verify: test.verify.map((entry, entryIndex): ParsedVerifier => {
        const entryPath = [...path, "verify", entryIndex];
        const at = exprAt(root, entryPath)!.location;
        const field = (name: string) => exprAt(root, [...entryPath, name]);
        switch (entry.kind) {
          case "equal":
          case "match":
            return {
              kind: entry.kind,
              expected: field(entry.kind)!,
              location: at,
            };
          case "throws":
            return { ...entry, location: at };
          case "custom":
            return {
              kind: "custom",
              ref: ref(entry.verifier),
              expected: field("expected"),
              location: at,
            };
        }
      }),
    };
  });

  return { tests: parsedTests, modules: [...modules] };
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
