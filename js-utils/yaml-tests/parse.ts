import { isMap, isScalar, LineCounter, parseDocument, type Node } from "yaml";
import {
  ID,
  INPUT,
  parseExpr,
  parseFixtures,
  parseInput,
  type Expr,
  type ExprCall,
  type ModuleRef,
  type ParseContext,
  type ParsedInput,
  type Scope,
} from "./expr.js";
import {
  CALL,
  callTag,
  FROM,
  fromTag,
  TreeReader,
  YamlTestsError,
  type Location,
} from "./tree.js";

export type { ModuleRef, ParsedInput } from "./expr.js";
export type { Location } from "./tree.js";
export { YamlTestsError } from "./tree.js";

export interface ParsedStep extends ParsedInput {
  id?: string;
  expect?: ParsedExpect;
}

export interface ParsedExpect {
  equal?: Expr;
  match?: Expr;
  /** The same items as a list, in any order, each as many times. */
  arrayEqualsUnordered?: Expr;
  throws?: ExpectedThrow;
  /** The call must return, and nothing else is checked. */
  passes?: true;
  todo?: Location;
  location: Location;
}

export type ExpectedThrow = true | { message?: string; name?: string };

export interface ParsedTest {
  name: string;
  mode: "run" | "skip" | "only";
  env: Record<string, string | null>;
  /** Fixture values this test uses instead of the file's. */
  overrides: Map<string, Expr>;
  steps: Array<ParsedStep>;
  location: Location;
}

/**
 * What a test step's call and params default to, then per call, by
 * `module#export`, defaults merged after those, `!call`s included.
 */
export interface ParsedDefaults {
  tests: ParsedInput;
  calls: Map<string, ParsedInput>;
}

export interface ParsedFile {
  /** In the file's order, so each can use the ones above it. */
  fixtures: Map<string, Expr>;
  defaults: ParsedDefaults;
  tests: Array<ParsedTest>;
  /** How many of the file's tests run at once; 1 runs them in order. */
  concurrency: number;
  /** Every module the file references, in first-use order. */
  modules: Array<string>;
}

const FILE = {
  concurrency: "unknown?",
  env: "unknown?",
  fixtures: "unknown?",
  defaults: "unknown?",
  tests: "unknown",
} as const;
const DEFAULTS = { tests: "unknown?", calls: "unknown?" } as const;
const CALL_DEFAULTS = { args: "unknown?", params: "unknown?" } as const;
const STEP = { ...INPUT, id: "string?", expect: "unknown?" } as const;
const TEST = {
  name: "string",
  env: "unknown?",
  overrides: "unknown?",
  steps: "unknown",
  skip: "boolean?",
  only: "boolean?",
} as const;
const MODES = ["skip", "only"] as const;
const EXPECTATIONS = [
  "equal",
  "match",
  "arrayEqualsUnordered",
  "throws",
  "passes",
];
const THROWS = { message: "string?", name: "string?" } as const;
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
    customTags: [callTag, fromTag],
  });
  if (doc.errors.length > 0) {
    throw new YamlTestsError(`${file}: ${doc.errors[0].message}`);
  }
  const unknownTag = doc.warnings.find(
    ({ code }) => code === "TAG_RESOLVE_FAILED",
  );
  if (unknownTag) {
    const [{ line, col } = { line: 0, col: 0 }] = unknownTag.linePos ?? [];
    const tag = /Unresolved tag: (\S+)/.exec(unknownTag.message)?.[1];
    const message =
      tag === CALL
        ? `${CALL} takes a step: call, and args or params`
        : tag === FROM
          ? `${FROM} takes a step id or fixture name`
          : `unknown tag ${tag}; YAML tests take ${CALL} and ${FROM}`;
    throw new YamlTestsError(`${file}:${line}:${col}: ${message}`);
  }
  if (!doc.contents) throw new YamlTestsError(`${file}: the file is empty`);

  const reader = new TreeReader(file, doc, lineCounter);
  const root = reader.expectShape(doc.contents, "the file", FILE);
  const modules = new Set<string>();
  const ctx: ParseContext = {
    reader,
    ref: (text) => {
      const parsed = parseRef(text);
      modules.add(parsed.module);
      return parsed;
    },
    fixtures: new Set(),
    used: new Set(),
  };

  const fixtures = root.fixtures
    ? parseFixtures(ctx, root.fixtures)
    : new Map<string, Expr>();
  const defaults: ParsedDefaults = root.defaults
    ? parseDefaults(ctx, root.defaults)
    : {
        tests: { location: reader.locate(doc.contents), uses: [] },
        calls: new Map(),
      };
  const env = parseEnv(ctx, root.env);
  const tests = reader.expectList(root.tests, "tests");
  if (tests.items.length === 0) {
    return reader.fail(tests.location, "tests must not be empty");
  }
  const names = [...fixtures.keys()];
  const parsed = tests.items.map((test) => parseTest(ctx, test, env, names));

  // A fixture, or a test's override of one, only uses the fixtures above it,
  // so none waits on itself.
  const fixtureCalls: Array<ExprCall> = [];
  const definitions = [
    ...fixtures,
    ...parsed.flatMap(({ overrides }) => [...overrides]),
  ];
  for (const [name, expr] of definitions) {
    const above = new Set(names.slice(0, names.indexOf(name)));
    for (const call of callsIn(expr)) {
      fixtureCalls.push(call);
      const missing = defaults.calls
        .get(refKey(call.step.call))
        ?.uses.find((id) => !above.has(id));
      if (missing !== undefined) {
        reader.fail(
          call.location,
          `fixture ${name} uses ${missing} through defaults.calls, which isn't above it`,
        );
      }
    }
  }

  const called = new Set([
    ...parsed.flatMap(({ steps }) =>
      steps.flatMap(({ call = defaults.tests.call }) =>
        call ? [refKey(call)] : [],
      ),
    ),
    ...fixtureCalls.map(({ step }) => refKey(step.call)),
  ]);
  for (const [key, { location }] of defaults.calls) {
    if (!called.has(key)) reader.fail(location, `no step calls ${key}`);
  }

  // `process.env` is one for every test, so tests that run at once can't each
  // have their own.
  const concurrency = root.concurrency
    ? parseConcurrency(ctx, root.concurrency)
    : 1;
  const withEnv = parsed.find(({ env }) => Object.keys(env).length > 0);
  if (concurrency > 1 && withEnv) {
    reader.fail(
      Object.keys(env).length > 0 ? reader.locate(root.env!) : withEnv.location,
      "tests that run at once can't set env; set concurrency.max to 1",
    );
  }

  return {
    fixtures,
    defaults,
    tests: parsed,
    concurrency,
    modules: [...modules],
  };
}

/** The `!call`s in `expr`, outermost first. */
function callsIn(expr: Expr): Array<ExprCall> {
  switch (expr.kind) {
    case "call":
      return [expr, ...(expr.step.params ? callsIn(expr.step.params) : [])];
    case "map":
      return [...expr.entries.values()].flatMap(callsIn);
    case "array":
      return expr.items.flatMap(callsIn);
    default:
      return [];
  }
}

/** `concurrency: { max }`: how many tests run at once. */
function parseConcurrency(ctx: ParseContext, node: Node): number {
  const { reader } = ctx;
  const { max } = reader.expectShape(
    node,
    "concurrency",
    { max: "unknown" },
    { strict: true },
  );
  const { value } = reader.expectScalar(
    max,
    "max must be a whole number, 1 or more",
  );
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return reader.fail(
      reader.locate(max),
      "max must be a whole number, 1 or more",
    );
  }
  return value;
}

function parseDefaults(ctx: ParseContext, node: Node): ParsedDefaults {
  const { reader } = ctx;
  const fields = reader.expectShape(node, "defaults", DEFAULTS, {
    strict: true,
  });
  const calls = new Map<string, ParsedInput>();
  if (fields.calls) {
    const { entries } = reader.expectMap(fields.calls, "defaults.calls");
    for (const [text, value] of entries) {
      const what = `the defaults for ${text}`;
      reader.expectShape(value, what, CALL_DEFAULTS, { strict: true });
      const key = refKey(ctx.ref(text));
      if (calls.has(key)) {
        reader.fail(reader.locate(value), `two defaults for ${key}`);
      }
      calls.set(key, parseInput(ctx, value, "calls", what));
    }
  }
  const tests = fields.tests
    ? parseInput(ctx, fields.tests, "defaults", "defaults.tests")
    : { location: reader.locate(node), uses: [] };
  if (fields.tests) {
    reader.expectShape(fields.tests, "defaults.tests", INPUT, { strict: true });
  }
  return { tests, calls };
}

function parseTest(
  ctx: ParseContext,
  node: Node,
  fileEnv: Record<string, string | null>,
  fixtures: Array<string>,
): ParsedTest {
  const { reader } = ctx;
  const fields = reader.expectShape(node, "a test", TEST, { strict: true });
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
    const parsed = parseStep(ctx, step, ids);
    if (parsed.id === undefined) return parsed;
    if (ids.has(parsed.id)) {
      reader.fail(parsed.location, `two steps have id ${parsed.id}`);
    }
    if (ctx.fixtures.has(parsed.id)) {
      reader.fail(parsed.location, `a fixture has name ${parsed.id} too`);
    }
    ids.add(parsed.id);
    return parsed;
  });

  return {
    name: fields.name,
    location,
    mode: modes[0] ?? "run",
    env: { ...fileEnv, ...parseEnv(ctx, fields.env) },
    overrides: fields.overrides
      ? parseOverrides(ctx, fields.overrides, fixtures)
      : new Map(),
    steps,
  };
}

/** Each override, parsed where only the fixtures above the one it replaces are in scope. */
function parseOverrides(
  ctx: ParseContext,
  node: Node,
  fixtures: Array<string>,
): Map<string, Expr> {
  const { reader } = ctx;
  const all = ctx.fixtures;
  const overrides = new Map<string, Expr>();
  for (const [name, value] of reader.expectMap(node, "overrides").entries) {
    const index = fixtures.indexOf(name);
    if (index < 0) {
      reader.fail(reader.locate(value), `no fixture has name ${name}`);
    }
    ctx.fixtures = new Set(fixtures.slice(0, index));
    try {
      overrides.set(name, parseExpr(ctx, value, "fixtures"));
    } finally {
      ctx.fixtures = all;
    }
  }
  return overrides;
}

function parseStep(ctx: ParseContext, node: Node, scope: Scope): ParsedStep {
  const { reader } = ctx;
  const fields = reader.expectShape(node, "a step", STEP, { strict: true });
  const location = reader.locate(node);
  if (fields.id !== undefined && !ID.test(fields.id)) {
    reader.fail(location, "a step id is letters, digits, _ and -");
  }
  return {
    ...parseInput(ctx, node, scope, "a step"),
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
  const keys = [...entries.keys()].filter((key) => key !== "todo");
  if (keys.length === 0 || keys.some((key) => !EXPECTATIONS.includes(key))) {
    return reader.fail(
      location,
      "expect takes equal, match, arrayEqualsUnordered, throws and passes",
    );
  }
  const throws = entries.get("throws");
  if (throws && keys.length > 1) {
    return reader.fail(location, "expect can't check both a throw and a value");
  }
  const passes = entries.get("passes");
  if (passes && keys.length > 1) {
    return reader.fail(
      location,
      "passes can't go with equal, match or arrayEqualsUnordered",
    );
  }
  if (passes && !reader.expectBoolean(passes, "passes")) {
    return reader.fail(
      reader.locate(passes),
      "passes must be true; use throws for a step that fails",
    );
  }
  const expr = (key: string) => {
    const value = entries.get(key);
    return value && parseExpr(ctx, value, scope);
  };
  const todo = entries.get("todo");
  return {
    equal: expr("equal"),
    match: expr("match"),
    arrayEqualsUnordered: expr("arrayEqualsUnordered"),
    throws: throws && parseThrows(ctx, throws),
    passes: passes && true,
    todo: todo && parseTodo(ctx, todo),
    location,
  };
}

/** Where `todo` is, if it's true. */
function parseTodo(ctx: ParseContext, node: Node): Location | undefined {
  const { reader } = ctx;
  return reader.expectBoolean(node, "todo") ? reader.locate(node) : undefined;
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
    const map = reader.expectMap(node, "throws");
    return reader.readShape(map, "throws", THROWS, { strict: true });
  }
  return reader.fail(
    location,
    "throws takes true, a message, or { message, name }",
  );
}

/** `ref` as `path#export`, the key of its per-call defaults. */
export function refKey({ module, export: name }: ModuleRef): string {
  return `${module}#${name}`;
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
