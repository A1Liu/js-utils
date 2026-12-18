import { isMap, isScalar, isSeq, type Node } from "yaml";
import { FACTORY, FIXTURE, type Location, type TreeReader } from "./tree.js";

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

export type Expr = ExprValue | ExprMap | ExprArray | ExprFixture | ExprFactory;

/** What parsing shares: the document's reader and where module refs go. */
export interface ParseContext {
  reader: TreeReader;
  /** Parses `path#export` and records the module for the plugin to import. */
  ref(text: string): ModuleRef;
}

/** The `fixtures` map's entries, the only place factories go. */
export function parseFixtures(
  ctx: ParseContext,
  node: Node,
): Map<string, Expr> {
  const fixtures = new Map<string, Expr>();
  for (const [name, definition] of ctx.reader.expectMap(node, "fixtures")
    .entries) {
    fixtures.set(name, parseExpr(ctx, definition, true));
  }
  return fixtures;
}

/** An expression located where `node` is, even when it's an alias. */
export function parseExpr(
  ctx: ParseContext,
  node: Node,
  inFixtures = false,
): Expr {
  const { reader } = ctx;
  const { node: target, location } = reader.unalias(node);

  if (target.tag === FIXTURE) {
    if (!isScalar(target) || typeof target.value !== "string") {
      return reader.fail(location, `${FIXTURE} takes a fixture name`);
    }
    return { kind: "fixture", name: target.value, location };
  }
  if (target.tag === FACTORY) {
    return parseFactory(ctx, target, location, inFixtures);
  }
  if (isMap(target)) {
    const entries = new Map<string, Expr>();
    for (const [key, value] of reader.entriesOf(target)) {
      entries.set(key, parseExpr(ctx, value, inFixtures));
    }
    return { kind: "map", entries, location };
  }
  if (isSeq(target)) {
    const items = target.items.map((item) =>
      parseExpr(ctx, reader.child(item, target), inFixtures),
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

  const fields = reader.entriesOf(node);
  for (const key of fields.keys()) {
    if (key !== "call" && key !== "args") {
      reader.fail(location, `${FACTORY} takes only call and args`);
    }
  }
  const call = fields.get("call");
  if (!call) return reader.fail(location, `${FACTORY} needs call: path#export`);
  const func = ctx.ref(reader.expectString(call, `${FACTORY} call`));

  const args = fields.get("args");
  return {
    kind: "factory",
    func,
    args: args
      ? parseExpr(ctx, args, true)
      : { kind: "array", items: [], location },
    location,
  };
}
