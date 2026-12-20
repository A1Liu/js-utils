import { isMap, isScalar, isSeq, type Node } from "yaml";
import {
  CALL,
  FROM,
  type Location,
  type MapNode,
  type TreeReader,
} from "./tree.js";

/** `path#export`; the export defaults to `default`. */
export interface ModuleRef {
  module: string;
  export: string;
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
 * runtime merges each into the defaults.
 */
export interface ParsedInput {
  call?: ModuleRef;
  params?: Expr;
  /** The fixtures it refers to itself. */
  uses: Array<string>;
  location: Location;
}

/** `!call`: a step a fixture runs once per test, when the test first needs it. */
export interface ExprCall {
  kind: "call";
  step: ParsedInput & { call: ModuleRef };
  location: Location;
}

/** `!from id.key`: a fixture or an earlier step's output, then `path` into it. */
export interface ExprFrom {
  kind: "from";
  id: string;
  path: Array<string>;
  location: Location;
}

export type Expr = ExprValue | ExprMap | ExprArray | ExprCall | ExprFrom;

/**
 * Where an expression is: in `fixtures`, the file's `defaults`, `defaults.calls`,
 * or in a step after the steps with these ids.
 */
export type Scope = "fixtures" | "defaults" | "calls" | ReadonlySet<string>;

/** What parsing shares: the document's reader and where module refs go. */
export interface ParseContext {
  reader: TreeReader;
  /** Parses `path#export` and records the module for the plugin to import. */
  ref(text: string): ModuleRef;
  /** The fixtures `!from` can refer to here. */
  fixtures: ReadonlySet<string>;
  /** Where `!from` records the fixtures it refers to. */
  used: Set<string>;
}

/** A step id or fixture name. */
export const ID = /^[A-Za-z_][\w-]*$/;

export const INPUT = {
  call: "string?",
  args: "unknown?",
  params: "unknown?",
} as const;

/** The fixtures, each parsed where only the ones above it are in scope. */
export function parseFixtures(
  ctx: ParseContext,
  node: Node,
): Map<string, Expr> {
  const { reader } = ctx;
  const fixtures = new Map<string, Expr>();
  for (const [name, definition] of reader.expectMap(node, "fixtures").entries) {
    if (!ID.test(name)) {
      reader.fail(
        reader.locate(definition),
        "a fixture name is letters, digits, _ and -",
      );
    }
    ctx.fixtures = new Set(fixtures.keys());
    fixtures.set(name, parseExpr(ctx, definition, "fixtures"));
  }
  ctx.fixtures = new Set(fixtures.keys());
  return fixtures;
}

/** An expression located where `node` is, even when it's an alias. */
export function parseExpr(ctx: ParseContext, node: Node, scope: Scope): Expr {
  const { reader } = ctx;
  const { node: target, location } = reader.unalias(node);

  if (target.tag === FROM) return parseFrom(ctx, target, location, scope);
  if (target.tag === CALL) return parseCall(ctx, target, location, scope);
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

/** A step's call and params, from a node with `call`, `args` and `params`. */
export function parseInput(
  ctx: ParseContext,
  node: Node,
  scope: Scope,
  what: string,
): ParsedInput {
  const fields = ctx.reader.expectShape(node, what, INPUT);
  return inputOf(ctx, fields, ctx.reader.locate(node), scope, what);
}

function inputOf(
  ctx: ParseContext,
  fields: { call?: string; args?: Node; params?: Node },
  location: Location,
  scope: Scope,
  what: string,
): ParsedInput {
  if (fields.args && fields.params) {
    ctx.reader.fail(location, `${what} sets both args and params`);
  }
  const [params, uses] = collecting(ctx, (): Expr | undefined => {
    if (!fields.args) {
      return fields.params && parseExpr(ctx, fields.params, scope);
    }
    const args = parseExpr(ctx, fields.args, scope);
    const entries = new Map([["args", args]]);
    return { kind: "map", entries, location: args.location };
  });
  return {
    call: fields.call === undefined ? undefined : ctx.ref(fields.call),
    params,
    uses,
    location,
  };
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

function parseCall(
  ctx: ParseContext,
  node: Node,
  location: Location,
  scope: Scope,
): ExprCall {
  const { reader } = ctx;
  if (scope !== "fixtures") {
    return reader.fail(location, `${CALL} only works in fixtures`);
  }
  if (!isMap(node)) {
    return reader.fail(
      location,
      `${CALL} takes a step: call, and args or params`,
    );
  }
  const map: MapNode = { location, entries: reader.entriesOf(node) };
  const fields = reader.readShape(
    map,
    CALL,
    { ...INPUT, call: "string" },
    { strict: true },
  );
  const step = inputOf(ctx, fields, location, scope, CALL);
  return { kind: "call", step: { ...step, call: step.call! }, location };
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
