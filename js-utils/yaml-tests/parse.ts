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
  checkNames,
  ID,
  Input,
  parseExpr,
  parseFixture,
  parseInput,
  Scope,
  type Expr,
  type ModuleRef,
  type ParseContext,
  type ParsedInput,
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
  concurrent: boolean;

  fixtures: Map<string, ParsedInput>;
  env: Record<string, string | undefined>;
  defaults: ParsedDefaults;

  tests: Array<ParsedTest>;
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
  overrides: z.record(z.unknown()).optional(),
  mode: z.enum(["skip", "only", "run"]).default("run"),
});

const TestSchema = TestFields.extend({
  steps: z.array(z.unknown()).nonempty(),
}).strict();

/** A one-step test, with the step's keys beside the test's. */
const InlineTestSchema = TestFields.extend(
  StepSchema.omit({ id: true }).shape,
).strict();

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
  };

  const scope = new Scope(new Set());

  const fixtures = parseFixtures(ctx, scope, root.fixtures ?? new Map());

  for (const key of fixtures.keys()) {
    scope.fixtureNames.add(key);
  }

  const defaults = parseDefaults(
    ctx,
    scope,
    root.defaults ?? { [LOCATION]: root[LOCATION] },
  );

  const env = parseEnv(root.env);
  const names = [...fixtures.keys()];
  const parsed = root.tests.map((test) => parseTest(ctx, test, scope));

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
    steps.map(({ call, value }) =>
      value ? undefined : (call ?? defaults.tests.call),
    ),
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

  const concurrent = root.concurrent ?? false;

  return {
    fixtures,
    defaults,
    env,
    tests: parsed,
    concurrent,
    modules: [...modules],
  };
}

/**
 * The fixtures, each a step run once per test when the test first needs it,
 * and parsed where only the ones above it are in scope.
 */
export function parseFixtures(
  ctx: ParseContext,
  scope: Scope,
  definitions: Map<string, Node>,
): Map<string, ParsedInput> {
  const fixtures = new Map<string, ParsedInput>();
  for (const [name, definition] of definitions) {
    fixtures.set(name, parseFixture(ctx, name, definition, scope.child()));
    scope.allowedNames.add(name);
  }

  return fixtures;
}

/**
 * Names aren't checked here: whether a step has one depends on the test, so
 * the runtime fails where one is missing.
 */
function parseDefaults(
  ctx: ParseContext,
  scope: Scope,
  defaults: Read<typeof DefaultsSchema>,
): ParsedDefaults {
  const calls = new Map<string, ParsedInput>();
  for (const [text, input] of defaults.calls ?? []) {
    const key = refKey(ctx.ref(text));
    if (calls.has(key)) {
      ctx.reader.fail(input[LOCATION], `two defaults for ${key}`);
    }
    calls.set(
      key,
      parseInput(ctx, input, scope.child(), `the defaults for ${text}`),
    );
  }
  const tests = defaults.tests
    ? parseInput(ctx, defaults.tests, scope.child(), "defaults.tests")
    : { location: defaults[LOCATION], uses: [] };
  return { tests, calls };
}

function parseTest(ctx: ParseContext, node: Node, scope: Scope): ParsedTest {
  const { reader } = ctx;
  const { fields, steps: stepFields, location } = readTest(reader, node);

  const testScope = scope.child();
  const steps = stepFields.map((step) => {
    const parsed = parseStep(ctx, step, testScope.child());
    if (parsed.id === undefined) return parsed;

    if (scope.fixtureNames.has(parsed.id)) {
      reader.fail(parsed.location, `a fixture has name ${parsed.id} too`);
    }

    if (testScope.allowedNames.has(parsed.id)) {
      reader.fail(parsed.location, `two steps have id ${parsed.id}`);
    }

    testScope.allowedNames.add(parsed.id);
    return parsed;
  });

  return {
    name: fields.name,
    location,
    mode: fields.mode,
    overrides: fields.overrides
      ? parseOverrides(ctx, scope, fields.overrides)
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
  scope: Scope,
  values: Map<string, Node>,
): Map<string, ParsedInput> {
  const { reader } = ctx;
  const names = [...scope.fixtureNames];
  const overrides = new Map<string, ParsedInput>();
  for (const [name, value] of values) {
    if (!scope.fixtureNames.has(name)) {
      reader.fail(reader.locate(value), `no fixture has name ${name}`);
    }

    const above = new Set(names.slice(0, names.indexOf(name)));
    overrides.set(
      name,
      parseFixture(ctx, name, value, new Scope(above, scope)),
    );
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
    : ctx.reader.readShape(step, "a test", InlineTestSchema);

  const parsed = {
    ...parseInput(ctx, fields, scope, "a step"),
    id: fields.id,
    expect: fields.expect && parseExpect(ctx, fields.expect, scope),
  };
  checkNames(ctx, scope);
  return parsed;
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
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of values) {
    Object.defineProperty(result, key, {
      value: value ?? undefined,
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
