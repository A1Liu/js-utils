import {
  isMap,
  isNode,
  isScalar,
  LineCounter,
  parseDocument,
  type Node,
} from "yaml";
import { z } from "zod";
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
  LOCATION,
  TreeReader,
  YamlTestsError,
  type Location,
  type MapNode,
  type Read,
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
 * `module#export.property...`, defaults merged after those, `!call`s included.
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
  /** Whether the file's tests run at the same time. */
  concurrent: boolean;
  /** Every module the file references, in first-use order. */
  modules: Array<string>;
}

const ENV_VALUE = "env values are strings or null; quote it";
const ENV = z.record(z.string({ message: ENV_VALUE }).nullable());
const DEFAULTS = z
  .object({
    tests: INPUT.strict().optional(),
    calls: z
      .record(
        z
          .object({
            args: z.unknown().optional(),
            params: z.unknown().optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
const FILE = z.object({
  concurrent: z.boolean().optional(),
  env: ENV.optional(),
  fixtures: z
    .record(
      z.string().regex(ID, "a fixture name is letters, digits, _ and -"),
      z.unknown(),
    )
    .optional(),
  defaults: DEFAULTS.optional(),
  tests: z.array(z.unknown()).nonempty(),
});
const STEP = INPUT.extend({
  id: z.string().regex(ID, "a step id is letters, digits, _ and -").optional(),
  expect: z.unknown().optional(),
}).strict();
const TEST_FIELDS = z.object({
  name: z.string().min(1),
  env: ENV.optional(),
  overrides: z.record(z.unknown()).optional(),
  skip: z.boolean().optional(),
  only: z.boolean().optional(),
});
const TEST = TEST_FIELDS.extend({
  steps: z.array(z.unknown()).nonempty(),
}).strict();
/** A one-step test, with the step's keys beside the test's. */
const INLINE_TEST = TEST_FIELDS.extend(STEP.omit({ id: true }).shape).strict();
const STEP_KEYS = Object.keys(STEP.shape);
const MODES = ["skip", "only"] as const;
const EXPECTATIONS = [
  "equal",
  "match",
  "arrayEqualsUnordered",
  "throws",
  "passes",
];
const THROWS = z
  .object({
    message: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
  })
  .strict();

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
  const defaults = parseDefaults(
    ctx,
    root.defaults ?? { [LOCATION]: root[LOCATION] },
  );
  const env = parseEnv(root.env);
  const names = [...fixtures.keys()];
  const parsed = root.tests.map((test) => parseTest(ctx, test, env, names));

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
  const concurrent = root.concurrent ?? false;
  const withEnv = parsed.find(({ env }) => Object.keys(env).length > 0);
  const envNode =
    isMap(doc.contents) && Object.keys(env).length > 0
      ? (doc.contents.get("env", true) as Node | undefined)
      : undefined;
  if (concurrent && withEnv) {
    reader.fail(
      envNode ? reader.locate(envNode) : withEnv.location,
      "a concurrent file's tests can't set env",
    );
  }

  return {
    fixtures,
    defaults,
    tests: parsed,
    concurrent,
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

function parseDefaults(
  ctx: ParseContext,
  defaults: Read<typeof DEFAULTS>,
): ParsedDefaults {
  const calls = new Map<string, ParsedInput>();
  for (const [text, input] of defaults.calls ?? []) {
    const key = refKey(ctx.ref(text));
    if (calls.has(key)) {
      ctx.reader.fail(input[LOCATION], `two defaults for ${key}`);
    }
    calls.set(key, parseInput(ctx, input, "calls", `the defaults for ${text}`));
  }
  const tests = defaults.tests
    ? parseInput(ctx, defaults.tests, "defaults", "defaults.tests")
    : { location: defaults[LOCATION], uses: [] };
  return { tests, calls };
}

function parseTest(
  ctx: ParseContext,
  node: Node,
  fileEnv: Record<string, string | null>,
  fixtures: Array<string>,
): ParsedTest {
  const { reader } = ctx;
  const { fields, steps: stepFields, location } = readTest(reader, node);

  const modes = MODES.filter((mode) => fields[mode]);
  if (modes.length > 1) {
    return reader.fail(
      location,
      `this test sets more than one of ${modes.join(", ")}`,
    );
  }

  const ids = new Set<string>();
  const steps = stepFields.map((step) => {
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
    env: { ...fileEnv, ...parseEnv(fields.env) },
    overrides: fields.overrides
      ? parseOverrides(ctx, fields.overrides, fixtures)
      : new Map(),
    steps,
  };
}

/**
 * A test's own fields and its steps, either under `steps` or one step's keys
 * inline. Each step is read when it's parsed, as the test's whole map if it's
 * inline.
 */
function readTest(
  reader: TreeReader,
  node: Node,
): {
  fields: Read<typeof TEST_FIELDS>;
  steps: Array<Node | MapNode>;
  location: Location;
} {
  const map = reader.expectMap(node, "a test");
  const { entries, location } = map;
  if (entries.has("steps")) {
    const mixed = STEP_KEYS.find((key) => entries.has(key));
    if (mixed !== undefined) {
      reader.fail(
        location,
        `a test with steps doesn't take ${mixed}; put it in a step`,
      );
    }
    const fields = reader.readShape(map, "a test", TEST);
    return { fields, steps: fields.steps, location };
  }

  const id = entries.get("id");
  if (id) {
    reader.fail(
      reader.locate(id),
      "a one-step test doesn't take id; no later step can use it",
    );
  }
  if (!STEP_KEYS.some((key) => entries.has(key))) {
    reader.fail(location, "a test needs steps, or one step's keys inline");
  }
  const fields = reader.readShape(map, "a test", TEST_FIELDS);
  return { fields, steps: [map], location };
}

/** Each override, parsed where only the fixtures above the one it replaces are in scope. */
function parseOverrides(
  ctx: ParseContext,
  values: Map<string, Node>,
  fixtures: Array<string>,
): Map<string, Expr> {
  const { reader } = ctx;
  const all = ctx.fixtures;
  const overrides = new Map<string, Expr>();
  for (const [name, value] of values) {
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

function parseStep(
  ctx: ParseContext,
  step: Node | MapNode,
  scope: Scope,
): ParsedStep {
  const fields: Read<typeof STEP> = isNode(step)
    ? ctx.reader.expectShape(step, "a step", STEP)
    : ctx.reader.readShape(step, "a test", INLINE_TEST);
  return {
    ...parseInput(ctx, fields, scope, "a step"),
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
  if (passes && !reader.expectShape(passes, "passes", z.boolean())) {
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
  const todo = reader.expectShape(node, "todo", z.boolean());
  return todo ? reader.locate(node) : undefined;
}

function parseEnv(
  values: Map<string, string | null> = new Map(),
): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const [key, value] of values) {
    Object.defineProperty(result, key, {
      value,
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
  if (isMap(target)) return reader.expectShape(node, "throws", THROWS);
  return reader.fail(
    location,
    "throws takes true, a message, or { message, name }",
  );
}

/** `ref` as `path#export.property...`, the key of its per-call defaults. */
export function refKey({
  module,
  export: name,
  properties,
}: ModuleRef): string {
  return `${module}#${[name, ...properties].join(".")}`;
}

/**
 * `path#export.property...`, split at the last `#` when dotted identifiers
 * follow it, so `#subpath` imports and `#` in paths still work. A path ending
 * in `#name.ext` needs an explicit `#default`. The export defaults to
 * `default`.
 */
export function parseRef(text: string): ModuleRef {
  const match = /^(.+)#([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/.exec(text);
  if (!match) return { module: text, export: "default", properties: [] };
  const [name, ...properties] = match[2].split(".");
  return { module: match[1], export: name, properties };
}
