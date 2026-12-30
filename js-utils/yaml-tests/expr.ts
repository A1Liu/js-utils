import { isMap, isScalar, isSeq, type Node } from "yaml";
import { z } from "zod";
import {
  FROM,
  LOCATION,
  type Location,
  type Read,
  type TreeReader,
} from "./tree.js";

/** `path#export.property...`; the export defaults to `default`. */
export interface ModuleRef {
  module: string;
  export: string;
  /** Properties read off the export, in order. */
  properties: Array<string>;
}

export interface ExprValue {
  kind: "value";
  value: unknown;
  location: Location;
}

export interface ExprMap {
  kind: "map";
  entries: Map<string, Expr>;
  location: Location;
}

export interface ExprArray {
  kind: "array";
  items: Array<Expr>;
  location: Location;
}

/**
 * What a step calls, and with what: `args: x` is `params: { args: x }`. The
 * runtime merges each into the defaults. A step with `value` returns it, and
 * takes no call, params or defaults.
 */
export interface ParsedInput {
  call?: ModuleRef;
  params?: Expr;
  value?: Expr;
  /** The fixtures it refers to itself. */
  uses: Array<string>;
  location: Location;
}

/** `!from id.key`: a fixture or an earlier step's output, then `path` into it. */
export interface ExprFrom {
  kind: "from";
  id: string;
  path: Array<string>;
  location: Location;
}

export type Expr = ExprValue | ExprMap | ExprArray | ExprFrom;

/**
 * Where an expression is: in `fixtures`, `defaults.tests`, `defaults.calls`,
 * or in a step after the steps with these ids.
 */
export type Scope = "fixtures" | "defaults" | "calls" | ReadonlySet<string>;

/** What parsing shares: the document's reader and where module refs go. */
export interface ParseContext {
  reader: TreeReader;
  /**
   * Parses `path#export.property...` and records the module for the plugin to
   * import.
   */
  ref(text: string): ModuleRef;
  /** The fixtures `!from` can refer to here. */
  fixtures: ReadonlySet<string>;
  /** Where `!from` records the fixtures it refers to. */
  used: Set<string>;
}

/** A step id or fixture name. */
export const ID = /^[A-Za-z_][\w-]*$/;

export const INPUT = z.object({
  call: z.string().min(1).optional(),
  args: z.unknown().optional(),
  params: z.unknown().optional(),
});

/** A step's input, or `value` in place of a call. */
export const STEP_INPUT = INPUT.extend({ value: z.unknown().optional() });

const FIXTURE = STEP_INPUT.strict();

/**
 * The fixtures, each a step run once per test when the test first needs it,
 * and parsed where only the ones above it are in scope.
 */
export function parseFixtures(
  ctx: ParseContext,
  definitions: Map<string, Node>,
): Map<string, ParsedInput> {
  const fixtures = new Map<string, ParsedInput>();
  for (const [name, definition] of definitions) {
    ctx.fixtures = new Set(fixtures.keys());
    fixtures.set(name, parseFixture(ctx, name, definition));
  }
  ctx.fixtures = new Set(fixtures.keys());
  return fixtures;
}

/** Fixture `name`'s step, which needs a call or a value. */
export function parseFixture(
  ctx: ParseContext,
  name: string,
  definition: Node,
): ParsedInput {
  const what = `fixture ${name}`;
  const { node, location } = ctx.reader.resolve(definition);
  if (!isMap(node)) {
    ctx.reader.fail(
      location,
      `${what} is a step; for a plain value, use { value: ... }`,
    );
  }
  const fields = ctx.reader.expectShape(definition, what, FIXTURE);
  const input = parseInput(ctx, fields, "fixtures", what);
  if (!input.call && !input.value) {
    ctx.reader.fail(input.location, `${what} needs call or value`);
  }
  return input;
}

/** An expression located where `node` is, even when it's an alias. */
export function parseExpr(ctx: ParseContext, node: Node, scope: Scope): Expr {
  const { reader } = ctx;
  const { node: target, location } = reader.unalias(node);

  if (target.tag === FROM) return parseFrom(ctx, target, location, scope);
  if (isMap(target)) {
    const entries = new Map<string, Expr>();
    for (const [key, value] of reader.entriesOf(target)) {
      entries.set(key, parseExpr(ctx, value, scope));
    }
    return { kind: "map", entries, location };
  }
  if (isSeq(target)) {
    const items = target.items.map((item) =>
      parseExpr(ctx, reader.child(item, target), scope),
    );
    return { kind: "array", items, location };
  }
  const value = isScalar(target) ? target.value : null;
  return { kind: "value", value, location };
}

/** A step's call and params, or its value, from what `STEP_INPUT` reads. */
export function parseInput(
  ctx: ParseContext,
  fields: Read<typeof STEP_INPUT>,
  scope: Scope,
  what: string,
): ParsedInput {
  const location = fields[LOCATION];
  if (fields.args && fields.params) {
    ctx.reader.fail(location, `${what} sets both args and params`);
  }
  if (fields.value) {
    const other = (["call", "args", "params"] as const).find(
      (key) => fields[key] !== undefined,
    );
    if (other)
      ctx.reader.fail(location, `${what} sets both value and ${other}`);
  }
  const [{ params, value }, uses] = collecting(ctx, () => ({
    value: fields.value && parseExpr(ctx, fields.value, scope),
    params: parseParams(ctx, fields, scope),
  }));
  return {
    call: fields.call === undefined ? undefined : ctx.ref(fields.call),
    params,
    ...(value && { value }),
    uses,
    location,
  };
}

function parseParams(
  ctx: ParseContext,
  fields: Read<typeof INPUT>,
  scope: Scope,
): Expr | undefined {
  if (!fields.args) {
    return fields.params && parseExpr(ctx, fields.params, scope);
  }
  const args = parseExpr(ctx, fields.args, scope);
  const entries = new Map([["args", args]]);
  return { kind: "map", entries, location: args.location };
}

/** `parse`'s result, and the fixtures it refers to. */
export function collecting<T>(
  ctx: ParseContext,
  parse: () => T,
): [T, Array<string>] {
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

function parseFrom(
  ctx: ParseContext,
  node: Node,
  location: Location,
  scope: Scope,
): ExprFrom {
  const { reader } = ctx;
  if (!isScalar(node) || typeof node.value !== "string" || !node.value) {
    return reader.fail(location, `${FROM} takes a step id or fixture name`);
  }
  const [id, ...path] = node.value.split(".");
  if (typeof scope !== "string" && scope.has(id)) {
    return { kind: "from", id, path, location };
  }
  if (ctx.fixtures.has(id)) {
    ctx.used.add(id);
    return { kind: "from", id, path, location };
  }
  return reader.fail(
    location,
    scope === "fixtures"
      ? `no fixture above has name ${id}`
      : typeof scope === "string"
        ? `no fixture has name ${id}`
        : `no earlier step or fixture has id ${id}`,
  );
}
