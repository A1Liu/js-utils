import { isMap, isScalar, LineCounter, parseDocument, type Node } from "yaml";
import {
  parseExpr,
  parseFixtures,
  type Expr,
  type ModuleRef,
  type ParseContext,
  type Scope,
} from "./expr.js";
import {
  factoryTag,
  fixtureTag,
  fromTag,
  TreeReader,
  YamlTestsError,
  type Location,
} from "./tree.js";

export type { ModuleRef } from "./expr.js";
export type { Location } from "./tree.js";
export { YamlTestsError } from "./tree.js";

/**
 * What a step calls, and with what: `args: x` is `params: { args: x }`. The
 * runtime merges each into the file's defaults.
 */
export interface ParsedInput {
  call?: ModuleRef;
  params?: Expr;
  /** The lazy steps it refers to itself. */
  lazy: Array<string>;
  location: Location;
}

/** A step a test runs only if it needs its output, before its first step. */
export interface ParsedLazy extends ParsedInput {
  id: string;
  /** The lazy steps it needs, itself or through defaults: all above it. */
  needs: Array<string>;
}

export interface ParsedStep extends ParsedInput {
  id?: string;
  expect?: ParsedExpect;
}

export interface ParsedExpect {
  equal?: Expr;
  match?: Expr;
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
  steps: Array<ParsedStep>;
  /** The lazy steps its steps need, themselves or through defaults. */
  needs: Array<string>;
  location: Location;
}

/** The file's defaults, and per call, by `module#export`, defaults merged after them. */
export interface ParsedDefaults extends ParsedInput {
  calls: Map<string, ParsedInput>;
}

export interface ParsedFile {
  fixtures: Map<string, Expr>;
  /** In the file's order, so each one's needs come before it. */
  lazy: Map<string, ParsedLazy>;
  defaults: ParsedDefaults;
  tests: Array<ParsedTest>;
  /** Every module the file references, in first-use order. */
  modules: Array<string>;
}

const FILE = {
  env: "unknown?",
  fixtures: "unknown?",
  lazy: "unknown?",
  defaults: "unknown?",
  tests: "unknown",
} as const;
const INPUT = {
  call: "string?",
  args: "unknown?",
  params: "unknown?",
} as const;
const DEFAULTS = { ...INPUT, calls: "unknown?" } as const;
const CALL_DEFAULTS = { args: "unknown?", params: "unknown?" } as const;
const STEP = { ...INPUT, id: "string?", expect: "unknown?" } as const;
/** What a test's context already has, which a lazy step's id can't shadow. */
const CONTEXT_KEYS = [
  "task",
  "signal",
  "onTestFailed",
  "onTestFinished",
  "skip",
  "annotate",
  "expect",
];
const TEST = {
  name: "string",
  env: "unknown?",
  steps: "unknown",
  skip: "boolean?",
  only: "boolean?",
} as const;
const MODES = ["skip", "only"] as const;
const EXPECTATIONS = ["equal", "match", "throws", "passes"];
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
    customTags: [fixtureTag, factoryTag, fromTag],
  });
  if (doc.errors.length > 0) {
    throw new YamlTestsError(`${file}: ${doc.errors[0].message}`);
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
    lazy: new Set(),
    used: new Set(),
  };

  const fixtures = root.fixtures
    ? parseFixtures(ctx, root.fixtures)
    : new Map<string, Expr>();
  const lazy = root.lazy
    ? parseLazy(ctx, root.lazy)
    : new Map<string, ParsedLazy>();
  ctx.lazy = new Set(lazy.keys());
  const defaults: ParsedDefaults = root.defaults
    ? parseDefaults(ctx, root.defaults)
    : { location: reader.locate(doc.contents), lazy: [], calls: new Map() };
  const env = parseEnv(ctx, root.env);
  const tests = reader.expectList(root.tests, "tests");
  if (tests.items.length === 0) {
    return reader.fail(tests.location, "tests must not be empty");
  }
  const parsed = tests.items.map((test) => parseTest(ctx, test, env));

  /** What `input` needs, itself and through the defaults it gets. */
  const needs = (input: ParsedInput): Array<string> => {
    const call = input.call ?? defaults.call;
    const forCall = call && defaults.calls.get(refKey(call));
    return [
      ...new Set([...defaults.lazy, ...(forCall?.lazy ?? []), ...input.lazy]),
    ];
  };
  const above = new Set<string>();
  for (const step of lazy.values()) {
    step.needs = needs(step);
    const missing = step.needs.find((id) => !above.has(id));
    if (missing !== undefined) {
      reader.fail(
        step.location,
        `lazy step ${step.id} needs ${missing} through defaults, which isn't above it`,
      );
    }
    above.add(step.id);
  }
  for (const test of parsed) {
    test.needs = [...new Set(test.steps.flatMap(needs))];
  }

  const called = new Set(
    [...parsed.flatMap(({ steps }) => steps), ...lazy.values()].flatMap(
      ({ call = defaults.call }) => (call ? [refKey(call)] : []),
    ),
  );
  for (const [key, { location }] of defaults.calls) {
    if (!called.has(key)) reader.fail(location, `no step calls ${key}`);
  }

  return { fixtures, lazy, defaults, tests: parsed, modules: [...modules] };
}

/** Each lazy step, parsed where only the ones above it are in scope. */
function parseLazy(ctx: ParseContext, node: Node): Map<string, ParsedLazy> {
  const { reader } = ctx;
  const lazy = new Map<string, ParsedLazy>();
  for (const [id, value] of reader.expectMap(node, "lazy").entries) {
    const what = `lazy step ${id}`;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id) || CONTEXT_KEYS.includes(id)) {
      reader.fail(
        reader.locate(value),
        `a lazy step id is letters, digits and _, and not one of ${CONTEXT_KEYS.join(", ")}`,
      );
    }
    reader.expectShape(value, what, INPUT, { strict: true });
    ctx.lazy = new Set(lazy.keys());
    const input = parseInput(ctx, value, "lazy", what);
    lazy.set(id, { ...input, id, needs: [] });
  }
  return lazy;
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
      calls.set(key, parseInput(ctx, value, "defaults", what));
    }
  }
  return { ...parseInput(ctx, node, "defaults", "defaults"), calls };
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
    const parsed = parseStep(ctx, step, ids);
    if (parsed.id === undefined) return parsed;
    if (ids.has(parsed.id)) {
      reader.fail(parsed.location, `two steps have id ${parsed.id}`);
    }
    if (ctx.lazy.has(parsed.id)) {
      reader.fail(parsed.location, `a lazy step has id ${parsed.id} too`);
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
    needs: [],
  };
}

function parseStep(ctx: ParseContext, node: Node, scope: Scope): ParsedStep {
  const { reader } = ctx;
  const fields = reader.expectShape(node, "a step", STEP, { strict: true });
  const location = reader.locate(node);
  if (fields.id !== undefined && !/^[A-Za-z_][\w-]*$/.test(fields.id)) {
    reader.fail(location, "a step id is letters, digits, _ and -");
  }
  const [step, lazy] = collecting(ctx, () => ({
    ...parseInput(ctx, node, scope, "a step"),
    id: fields.id,
    expect: fields.expect && parseExpect(ctx, fields.expect, scope),
  }));
  return { ...step, lazy };
}

/** `parse`'s result, and the lazy steps it refers to. */
function collecting<T>(ctx: ParseContext, parse: () => T): [T, Array<string>] {
  const outer = ctx.used;
  const used = new Set<string>();
  ctx.used = used;
  try {
    return [parse(), [...used]];
  } finally {
    for (const id of used) outer.add(id);
    ctx.used = outer;
  }
}

function parseInput(
  ctx: ParseContext,
  node: Node,
  scope: Scope,
  what: string,
): ParsedInput {
  const { reader } = ctx;
  const fields = reader.expectShape(node, what, INPUT);
  const location = reader.locate(node);
  if (fields.args && fields.params) {
    reader.fail(location, `${what} sets both args and params`);
  }

  const [params, lazy] = collecting(ctx, (): Expr | undefined => {
    if (!fields.args)
      return fields.params && parseExpr(ctx, fields.params, scope);
    const args = parseExpr(ctx, fields.args, scope);
    const entries = new Map([["args", args]]);
    return { kind: "map", entries, location: args.location };
  });
  return {
    call: fields.call === undefined ? undefined : ctx.ref(fields.call),
    params,
    lazy,
    location,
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
      "expect takes equal, match, throws and passes",
    );
  }
  const throws = entries.get("throws");
  if (throws && keys.length > 1) {
    return reader.fail(location, "expect can't check both a throw and a value");
  }
  const passes = entries.get("passes");
  if (passes && keys.length > 1) {
    return reader.fail(location, "passes can't go with equal or match");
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
