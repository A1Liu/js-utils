import { isMap, isScalar, LineCounter, parseDocument, type Node } from "yaml";
import {
  parseExpr,
  type Expr,
  type ModuleRef,
  type ParseContext,
  type Scope,
} from "./expr.js";
import {
  fixtureTag,
  fromTag,
  TreeReader,
  YamlTestsError,
  type Location,
} from "./tree.js";

export type { ModuleRef } from "./expr.js";
export type { Location } from "./tree.js";
export { YamlTestsError } from "./tree.js";

/** A function called with `args` spread. Fixtures and steps are both one. */
export interface ParsedCall {
  call: ModuleRef;
  args: Expr;
  location: Location;
}

/** Called the first time a test refers to it; `cleanup` gets its output. */
export interface ParsedFixture extends ParsedCall {
  name: string;
  cleanup?: ModuleRef;
}

export interface ParsedStep extends ParsedCall {
  id?: string;
  expect?: ParsedExpect;
}

export interface ParsedExpect {
  equal?: Expr;
  match?: Expr;
  throws?: ExpectedThrow;
  location: Location;
}

export type ExpectedThrow = true | { message?: string; name?: string };

export interface ParsedTest {
  name: string;
  mode: "run" | "skip" | "only" | "fails";
  env: Record<string, string | null>;
  steps: Array<ParsedStep>;
  location: Location;
}

export interface ParsedFile {
  fixtures: Map<string, ParsedFixture>;
  tests: Array<ParsedTest>;
  /** Every module the file references, in first-use order. */
  modules: Array<string>;
}

const FILE = {
  env: "unknown?",
  fixtures: "unknown?",
  tests: "unknown",
} as const;
const CALL = { call: "string", args: "unknown?" } as const;
const FIXTURE = { ...CALL, cleanup: "string?" } as const;
const STEP = { ...CALL, id: "string?", expect: "unknown?" } as const;
const TEST = {
  name: "string",
  env: "unknown?",
  steps: "unknown",
  skip: "boolean?",
  only: "boolean?",
  fails: "boolean?",
} as const;
const MODES = ["skip", "only", "fails"] as const;
const EXPECTATIONS = ["equal", "match", "throws"];
const ENV_VALUE = "env values are strings or null; quote it";

/**
 * Parses a `*.test.yaml` source into tests whose args and expectations are
 * expressions for the runtime to evaluate.
 */
export function parseYamlTests(source: string, file: string): ParsedFile {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, {
    merge: true,
    lineCounter,
    customTags: [fixtureTag, fromTag],
  });
  if (doc.errors.length > 0) {
    throw new YamlTestsError(`${file}: ${doc.errors[0].message}`);
  }
  if (!doc.contents) throw new YamlTestsError(`${file}: the file is empty`);

  const reader = new TreeReader(file, doc, lineCounter);
  const root = reader.expectShape(doc.contents, "the file", FILE);
  const fixtureNodes = root.fixtures
    ? reader.expectMap(root.fixtures, "fixtures").entries
    : new Map<string, Node>();

  const modules = new Set<string>();
  const ctx: ParseContext = {
    reader,
    ref: (text) => {
      const parsed = parseRef(text);
      modules.add(parsed.module);
      return parsed;
    },
    fixtures: new Set(fixtureNodes.keys()),
  };

  const fixtures = parseFixtures(ctx, fixtureNodes);
  const env = parseEnv(ctx, root.env);
  const tests = reader.expectList(root.tests, "tests");
  if (tests.items.length === 0) {
    return reader.fail(tests.location, "tests must not be empty");
  }
  return {
    fixtures,
    tests: tests.items.map((test) => parseTest(ctx, test, env)),
    modules: [...modules],
  };
}

/** Each fixture can use only the fixtures declared above it. */
function parseFixtures(
  ctx: ParseContext,
  nodes: Map<string, Node>,
): Map<string, ParsedFixture> {
  const fixtures = new Map<string, ParsedFixture>();
  const above = new Set<string>();
  for (const [name, node] of nodes) {
    const fields = ctx.reader.expectShape(node, `fixture ${name}`, FIXTURE);
    fixtures.set(name, {
      name,
      ...parseCall(ctx, fields, ctx.reader.locate(node), { fixtures: above }),
      cleanup:
        fields.cleanup === undefined ? undefined : ctx.ref(fields.cleanup),
    });
    above.add(name);
  }
  return fixtures;
}

function parseCall(
  ctx: ParseContext,
  fields: { call: string; args?: Node },
  location: Location,
  scope: Scope,
): ParsedCall {
  return {
    call: ctx.ref(fields.call),
    args: fields.args
      ? parseExpr(ctx, fields.args, scope)
      : { kind: "array", items: [], location },
    location,
  };
}

function parseTest(
  ctx: ParseContext,
  node: Node,
  fileEnv: Record<string, string | null>,
): ParsedTest {
  const { reader } = ctx;
  const fields = reader.expectShape(node, "a test", TEST);
  const location = reader.locate(node);

  const modes = MODES.filter((mode) => fields[mode]);
  if (modes.length > 1) {
    return reader.fail(
      location,
      `this test sets more than one of ${modes.join(", ")}`,
    );
  }

  const nodes = reader.expectList(fields.steps, "steps");
  if (nodes.items.length === 0) {
    return reader.fail(nodes.location, "steps must not be empty");
  }
  const ids = new Set<string>();
  const steps = nodes.items.map((step) => {
    const parsed = parseStep(ctx, step, { fixtures: ctx.fixtures, steps: ids });
    if (parsed.id === undefined) return parsed;
    if (ids.has(parsed.id)) {
      reader.fail(parsed.location, `two steps have id ${parsed.id}`);
    }
    ids.add(parsed.id);
    return parsed;
  });

  return {
    name: fields.name,
    location,
    mode: modes[0] ?? "run",
    env: { ...fileEnv, ...parseEnv(ctx, fields.env) },
    steps,
  };
}

function parseStep(ctx: ParseContext, node: Node, scope: Scope): ParsedStep {
  const { reader } = ctx;
  const fields = reader.expectShape(node, "a step", STEP);
  const location = reader.locate(node);
  if (fields.id !== undefined && !/^[A-Za-z_][\w-]*$/.test(fields.id)) {
    reader.fail(location, "a step id is letters, digits, _ and -");
  }
  return {
    ...parseCall(ctx, fields, location, scope),
    id: fields.id,
    expect: fields.expect && parseExpect(ctx, fields.expect, scope),
  };
}

function parseExpect(
  ctx: ParseContext,
  node: Node,
  scope: Scope,
): ParsedExpect {
  const { reader } = ctx;
  const { entries, location } = reader.expectMap(node, "expect");
  const keys = [...entries.keys()];
  if (keys.length === 0 || keys.some((key) => !EXPECTATIONS.includes(key))) {
    return reader.fail(location, "expect takes equal, match and throws");
  }
  const throws = entries.get("throws");
  if (throws && keys.length > 1) {
    return reader.fail(location, "expect can't check both a throw and a value");
  }

  const expr = (key: string) => {
    const value = entries.get(key);
    return value && parseExpr(ctx, value, scope);
  };
  return {
    equal: expr("equal"),
    match: expr("match"),
    throws: throws && parseThrows(ctx, throws),
    location,
  };
}

function parseEnv(
  ctx: ParseContext,
  node: Node | undefined,
): Record<string, string | null> {
  const { reader } = ctx;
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
}

function parseThrows(ctx: ParseContext, node: Node): ExpectedThrow {
  const { reader } = ctx;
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
