import { isMap, isScalar, LineCounter, parseDocument, type Node } from "yaml";
import { ExprBuilder, type Expr, type ModuleRef } from "./expr.js";
import {
  factoryTag,
  fixtureTag,
  TreeReader,
  YamlTestsError,
  type Location,
  type Shaped,
} from "./tree.js";

export type { ModuleRef } from "./expr.js";
export type { Location } from "./tree.js";
export { YamlTestsError } from "./tree.js";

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
  fixtures: Map<string, Expr>;
  tests: Array<ParsedTest>;
  /** Every module the tests reference, in first-use order. */
  modules: Array<string>;
}

const INVOCATION = {
  runner: "string?",
  call: "string?",
  args: "unknown?",
  params: "unknown?",
  env: "unknown?",
} as const;
const FILE = { ...INVOCATION, fixtures: "unknown?", tests: "unknown" } as const;
const TEST = {
  name: "string",
  ...INVOCATION,
  verify: "unknown?",
  skip: "boolean?",
  only: "boolean?",
  fails: "boolean?",
} as const;
const MODES = ["skip", "only", "fails"] as const;
const ENV_VALUE = "env values are strings or null; quote it";

/** A file's or a test's own runner or call, inputs and env. */
type Invocation = Omit<Shaped<typeof INVOCATION>, "env"> & {
  env: Record<string, string | null>;
};

/**
 * Parses a `*.test.yaml` source into tests whose inputs and expectations are
 * expressions for the runtime to evaluate.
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
  if (!doc.contents) throw new YamlTestsError(`${file}: the file is empty`);

  const reader = new TreeReader(file, doc, lineCounter);
  const modules = new Set<string>();
  const ref = (text: string): ModuleRef => {
    const parsed = parseRef(text);
    modules.add(parsed.module);
    return parsed;
  };

  const invocation = (
    fields: Shaped<typeof INVOCATION>,
    location: Location,
    what: string,
  ): Invocation => {
    if (fields.runner !== undefined && fields.call !== undefined) {
      reader.fail(location, `${what} sets both runner and call`);
    }
    return { ...fields, env: env(fields.env) };
  };

  const env = (node: Node | undefined): Record<string, string | null> => {
    if (!node) return {};
    const result: Record<string, string | null> = {};
    for (const [key, value] of reader.expectMap(node, "env").entries) {
      const { value: scalar } = reader.expectScalar(value, ENV_VALUE);
      if (scalar !== null && typeof scalar !== "string") {
        reader.fail(reader.locate(value), ENV_VALUE);
      }
      Object.defineProperty(result, key, {
        value: scalar,
        enumerable: true,
        writable: true,
      });
    }
    return result;
  };

  const expectedThrow = (node: Node): ExpectedThrow => {
    const { node: target, location } = reader.resolve(node);
    if (isScalar(target) && target.value === true) return true;
    if (isScalar(target) && typeof target.value === "string") {
      return { message: target.value };
    }
    if (isMap(target)) {
      return reader.expectShape(node, "throws", {
        message: "string?",
        name: "string?",
      });
    }
    return reader.fail(
      location,
      "throws takes true, a message, or { message, name }",
    );
  };

  const verifier = (node: Node): ParsedVerifier => {
    const { entries, location } = reader.expectMap(node, "a verifier");
    const keys = [...entries.keys()];
    const field = (key: string) => entries.get(key)!;

    if (keys.length === 1 && (keys[0] === "equal" || keys[0] === "match")) {
      return { kind: keys[0], expected: exprs.build(field(keys[0])), location };
    }
    if (keys.length === 1 && keys[0] === "throws") {
      return {
        kind: "throws",
        expected: expectedThrow(field("throws")),
        location,
      };
    }
    if (
      keys.includes("verifier") &&
      keys.every((key) => key === "verifier" || key === "expected")
    ) {
      const expected = entries.get("expected");
      return {
        kind: "custom",
        ref: ref(reader.expectString(field("verifier"), "verifier")),
        expected: expected && exprs.build(expected),
        location,
      };
    }
    return reader.fail(
      location,
      "a verifier is one of {equal}, {match}, {throws}, or {verifier, expected}",
    );
  };

  const root = reader.expectShape(doc.contents, "the file", FILE);
  const exprs = new ExprBuilder(reader, ref);
  const parsedFixtures = root.fixtures
    ? exprs.fixtures(reader.expectMap(root.fixtures, "fixtures").entries)
    : new Map<string, Expr>();
  const defaults = invocation(root, reader.locate(doc.contents), "the file");

  const test = (node: Node): ParsedTest => {
    const fields = reader.expectShape(node, "a test", TEST);
    const location = reader.locate(node);
    const own = invocation(fields, location, "this test");
    const inherits = own.runner === undefined && own.call === undefined;
    const { runner, call } = inherits ? defaults : own;
    const input = (key: "args" | "params") =>
      inherits && own[key] === undefined ? defaults[key] : own[key];
    const args = input("args");
    const params = input("params");

    let parsedRunner: ParsedRunner;
    if (runner !== undefined) {
      if (args) {
        return reader.fail(
          location,
          "this test uses a runner, so it takes params, not args",
        );
      }
      parsedRunner = {
        kind: "runner",
        ref: ref(runner),
        params: params && exprs.build(params),
      };
    } else if (call !== undefined) {
      if (params) {
        return reader.fail(
          location,
          "this test uses call, so it takes args, not params",
        );
      }
      parsedRunner = {
        kind: "call",
        ref: ref(call),
        args: args ? exprs.build(args) : { kind: "array", items: [], location },
      };
    } else {
      return reader.fail(location, "this test has neither a runner nor a call");
    }

    const modes = MODES.filter((mode) => fields[mode]);
    if (modes.length > 1) {
      return reader.fail(
        location,
        `this test sets more than one of ${modes.join(", ")}`,
      );
    }

    return {
      name: fields.name,
      location,
      mode: modes[0] ?? "run",
      env: { ...defaults.env, ...own.env },
      runner: parsedRunner,
      verify: fields.verify
        ? reader.expectList(fields.verify, "verify").items.map(verifier)
        : [],
    };
  };

  const tests = reader.expectList(root.tests, "tests");
  if (tests.items.length === 0) {
    return reader.fail(tests.location, "tests must not be empty");
  }
  return {
    fixtures: parsedFixtures,
    tests: tests.items.map(test),
    modules: [...modules],
  };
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
