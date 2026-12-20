import { isMap, isScalar, isSeq, type Node } from "yaml";
import {
  FACTORY,
  FIXTURE,
  FROM,
  type Location,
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

/** `!fixture name`, resolved by the runtime. */
export interface ExprFixture {
  kind: "fixture";
  name: string;
  location: Location;
}

/** `func` called with `args` once per test that uses it. */
export interface ExprFactory {
  kind: "factory";
  func: ModuleRef;
  args: Expr;
  location: Location;
}

/** `!from id.key`: an earlier step's output, then `path` into it. */
export interface ExprFrom {
  kind: "from";
  id: string;
  path: Array<string>;
  location: Location;
}

export type Expr =
  | ExprValue
  | ExprMap
  | ExprArray
  | ExprFixture
  | ExprFactory
  | ExprFrom;

/**
 * Where an expression is: in `fixtures`, the file's `defaults`, `defaults.calls`
 * or `lazy`, or in a step after the steps with these ids.
 */
export type Scope =
  | "fixtures"
  | "defaults"
  | "calls"
  | "lazy"
  | ReadonlySet<string>;

/** What parsing shares: the document's reader and where module refs go. */
export interface ParseContext {
  reader: TreeReader;
  /** Parses `path#export` and records the module for the plugin to import. */
  ref(text: string): ModuleRef;
  /** The lazy steps `!from` can refer to here. */
  lazy: ReadonlySet<string>;
  /** Where `!from` records the lazy steps it refers to. */
  used: Set<string>;
}

/** The `fixtures` map's entries, the only place factories go. */
export function parseFixtures(
  ctx: ParseContext,
  node: Node,
): Map<string, Expr> {
  const fixtures = new Map<string, Expr>();
  for (const [name, definition] of ctx.reader.expectMap(node, "fixtures")
    .entries) {
    fixtures.set(name, parseExpr(ctx, definition, "fixtures"));
  }
  return fixtures;
}

/** An expression located where `node` is, even when it's an alias. */
export function parseExpr(ctx: ParseContext, node: Node, scope: Scope): Expr {
  const { reader } = ctx;
  const { node: target, location } = reader.unalias(node);

  if (target.tag === FIXTURE) {
    if (!isScalar(target) || typeof target.value !== "string") {
      return reader.fail(location, `${FIXTURE} takes a fixture name`);
    }
    return { kind: "fixture", name: target.value, location };
  }
  if (target.tag === FACTORY) {
    return parseFactory(ctx, target, location, scope === "fixtures");
  }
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

function parseFactory(
  ctx: ParseContext,
  node: Node,
  location: Location,
  inFixtures: boolean,
): ExprFactory {
  const { reader } = ctx;
  if (!inFixtures) {
    return reader.fail(location, `${FACTORY} only works inside fixtures`);
  }
  if (!isMap(node)) {
    return reader.fail(location, `${FACTORY} takes a map with call and args`);
  }

  const { call, args } = reader.readShape(
    { location, entries: reader.entriesOf(node) },
    FACTORY,
    { call: "string", args: "unknown?" },
    { strict: true },
  );
  return {
    kind: "factory",
    func: ctx.ref(call),
    args: args
      ? parseExpr(ctx, args, "fixtures")
      : { kind: "array", items: [], location },
    location,
  };
}

function parseFrom(
  ctx: ParseContext,
  node: Node,
  location: Location,
  scope: Scope,
): ExprFrom {
  const { reader } = ctx;
  if (!isScalar(node) || typeof node.value !== "string" || !node.value) {
    return reader.fail(location, `${FROM} takes a step id`);
  }
  if (scope === "fixtures") {
    return reader.fail(location, `${FROM} doesn't work in fixtures`);
  }
  if (scope === "defaults") {
    return reader.fail(
      location,
      `${FROM} doesn't work in the file's defaults, which lazy steps get too; use defaults.calls`,
    );
  }
  const [id, ...path] = node.value.split(".");
  if (typeof scope !== "string" && scope.has(id)) {
    return { kind: "from", id, path, location };
  }
  if (ctx.lazy.has(id)) {
    ctx.used.add(id);
    return { kind: "from", id, path, location };
  }
  return reader.fail(
    location,
    scope === "lazy"
      ? `no lazy step above has id ${id}`
      : scope === "calls"
        ? `no lazy step has id ${id}`
        : `no earlier step or lazy step has id ${id}`,
  );
}
