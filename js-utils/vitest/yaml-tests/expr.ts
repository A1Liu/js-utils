import { isMap, isScalar, isSeq, type Node } from "yaml";
import { FIXTURE, FROM, type Location, type TreeReader } from "./tree.js";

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

/** `!fixture name`: the fixture's output, made once per test. */
export interface ExprFixture {
  kind: "fixture";
  name: string;
  location: Location;
}

/** `!from id.key`: an earlier step's output, then `path` into it. */
export interface ExprFrom {
  kind: "from";
  id: string;
  path: Array<string>;
  location: Location;
}

export type Expr = ExprValue | ExprMap | ExprArray | ExprFixture | ExprFrom;

/** What parsing shares: the document's reader and where module refs go. */
export interface ParseContext {
  reader: TreeReader;
  /** Parses `path#export` and records the module for the plugin to import. */
  ref(text: string): ModuleRef;
  /** Every fixture the file declares. */
  fixtures: ReadonlySet<string>;
}

/** The names an expression may refer to where it's written. */
export interface Scope {
  fixtures: ReadonlySet<string>;
  /** Earlier steps' ids; absent outside a test. */
  steps?: ReadonlySet<string>;
}

/** An expression located where `node` is, even when it's an alias. */
export function parseExpr(ctx: ParseContext, node: Node, scope: Scope): Expr {
  const { reader } = ctx;
  const { node: target, location } = reader.unalias(node);

  if (target.tag === FIXTURE) {
    const name = tagged(ctx, target, location, "a fixture name");
    if (!scope.fixtures.has(name)) {
      return reader.fail(
        location,
        ctx.fixtures.has(name)
          ? "a fixture can only use fixtures declared above it"
          : `no fixture named ${name}`,
      );
    }
    return { kind: "fixture", name, location };
  }
  if (target.tag === FROM) {
    const [id, ...path] = tagged(ctx, target, location, "a step id").split(".");
    if (!scope.steps) {
      return reader.fail(location, `${FROM} only works in a test's steps`);
    }
    if (!scope.steps.has(id)) {
      return reader.fail(location, `no earlier step has id ${id}`);
    }
    return { kind: "from", id, path, location };
  }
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

function tagged(
  ctx: ParseContext,
  node: Node,
  location: Location,
  what: string,
): string {
  if (isScalar(node) && typeof node.value === "string" && node.value !== "") {
    return node.value;
  }
  return ctx.reader.fail(location, `${node.tag} takes ${what}`);
}
