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
  Input,
  parseExpr,
  parseFixture,
  parseFixtures,
  parseInput,
  type Expr,
  type ModuleRef,
  type ParseContext,
  type ParsedInput,
  type Scope,
} from "./expr.js";
import {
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
  todo?: Location;
  location: Location;
}

export type ExpectedThrow = true | false | { message?: string; name?: string };

export interface ParsedTest {
  name: string;
  mode: "run" | "skip" | "only";
  env: Record<string, string | null>;
  /** Fixture steps this test runs instead of the file's. */
  overrides: Map<string, ParsedInput>;
  steps: Array<ParsedStep>;
  location: Location;
}

/**
 * What a test step's call and params default to, then per call, by
 * `module#export.property...`, defaults merged after those, fixtures included.
 */
export interface ParsedDefaults {
  tests: ParsedInput;
  calls: Map<string, ParsedInput>;
}

export interface ParsedFile {
  /** Steps in the file's order, so each can use the ones above it. */
  fixtures: Map<string, ParsedInput>;
  defaults: ParsedDefaults;
  tests: Array<ParsedTest>;
  /** Whether the file's tests run at the same time. */
  concurrent: boolean;
  /** Every module the file references, in first-use order. */
  modules: Array<string>;
}

const EnvSchema = z.record(
  z.string({ message: "env values are strings or null; quote it" }).nullable(),
);

export const StepSchema = z.object({
  id: z.string().regex(ID, "a step id is letters, digits, _ and -").optional(),
  call: z.string().min(1).optional(),
  value: z.unknown().optional(),
  args: z.unknown().optional(),
  params: z.unknown().optional(),
  expect: z.unknown().optional(),
});

const DefaultsSchema = z
  .object({
    tests: Input.strict().optional(),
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

const FileSchema = z.object({
  concurrent: z.boolean().optional(),
  env: EnvSchema.optional(),
  fixtures: z
    .record(
      z.string().regex(ID, "a fixture name is letters, digits, _ and -"),
      z.unknown(),
    )
    .optional(),
  defaults: DefaultsSchema.optional(),
  tests: z.array(z.unknown()).nonempty(),
});

const TestFields = z.object({
  name: z.string().min(1),
  env: EnvSchema.optional(),
  overrides: z.record(z.unknown()).optional(),
  mode: z.enum(["skip", "only", "run"]).default("run"),
});

const TestSchema = TestFields.extend({
  steps: z.array(z.unknown()).nonempty(),
}).strict();

const STEP_KEYS = Object.keys(StepSchema.shape);
const EXPECTATIONS = ["equal", "match", "arrayEqualsUnordered", "throws"];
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
    customTags: [fromTag],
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
      tag === FROM
        ? `${FROM} takes a step id or fixture name`
        : `unknown tag ${tag}; YAML tests take ${FROM}`;
    throw new YamlTestsError(`${file}:${line}:${col}: ${message}`);
  }
  if (!doc.contents) throw new YamlTestsError(`${file}: the file is empty`);

  const reader = new TreeReader(file, doc, lineCounter);
  const root = reader.expectShape(doc.contents, "the file", FileSchema);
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
    : new Map<string, ParsedInput>();
  const defaults = parseDefaults(
    ctx,
    root.defaults ?? { [LOCATION]: root[LOCATION] },
  );
  const env = parseEnv(root.env);
  const names = [...fixtures.keys()];
  const parsed = root.tests.map((test) => parseTest(ctx, test, env, names));

  // A fixture, or a test's override of one, only uses the fixtures above it,
  // so none waits on itself.
  const definitions = [
    ...fixtures,
    ...parsed.flatMap(({ overrides }) => [...overrides]),
  ];
  for (const [name, { call, location }] of definitions) {
    const above = new Set(names.slice(0, names.indexOf(name)));
    const missing =
      call &&
      defaults.calls.get(refKey(call))?.uses.find((id) => !above.has(id));
    if (missing) {
      reader.fail(
        location,
        `fixture ${name} uses ${missing} through defaults.calls, which isn't above it`,
      );
    }
  }

  const testCalls = parsed.flatMap(({ steps }) =>
    steps.map(({ call }) => call ?? defaults.tests.call),
  );
  const fixtureCalls = definitions.map(([, { call }]) => call);
  const called = new Set(
    [...testCalls, ...fixtureCalls].flatMap((call) =>
      call ? [refKey(call)] : [],
    ),
  );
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

function parseDefaults(
  ctx: ParseContext,
  defaults: Read<typeof DefaultsSchema>,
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
    mode: fields.mode,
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
  fields: Read<typeof TestFields>;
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
    const fields = reader.readShape(map, "a test", TestSchema);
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
  const fields = reader.readShape(map, "a test", TestFields);
  return { fields, steps: [map], location };
}

/** Each override's step, parsed where only the fixtures above the one it replaces are in scope. */
function parseOverrides(
  ctx: ParseContext,
  values: Map<string, Node>,
  fixtures: Array<string>,
): Map<string, ParsedInput> {
  const { reader } = ctx;
  const all = ctx.fixtures;
  const overrides = new Map<string, ParsedInput>();
  for (const [name, value] of values) {
    const index = fixtures.indexOf(name);
    if (index < 0) {
      reader.fail(reader.locate(value), `no fixture has name ${name}`);
    }
    ctx.fixtures = new Set(fixtures.slice(0, index));
    try {
      overrides.set(name, parseFixture(ctx, name, value));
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
  const fields: Read<typeof StepSchema> = isNode(step)
    ? ctx.reader.expectShape(step, "a step", StepSchema.strict())
    : ctx.reader.readShape(step, "a test", StepSchema);

  const loc = fields[LOCATION];
  if (fields.args && fields.params) {
    ctx.reader.fail(loc, `args and params can't be set at the same time`);
  }

  if (fields.value) {
    const other = (["call", "args", "params"] as const).find(
      (key) => fields[key] !== undefined,
    );
    if (other)
      ctx.reader.fail(loc, `value doesn't work with args, call, or params`);
  }
  const [{ params, value }, uses] = collecting(ctx, () => ({
    value: fields.value && parseExpr(ctx, fields.value, scope),
    params: parseParams(ctx, fields, scope),
  }));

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
      "expect takes equal, match, arrayEqualsUnordered and throws",
    );
  }
  const throws = entries.get("throws");
  if (throws && keys.length > 1) {
    return reader.fail(location, "expect can't check both a throw and a value");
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
  if (isScalar(target) && target.value === false) return false;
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
