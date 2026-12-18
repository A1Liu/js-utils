// A `*.test.yaml` file as expressions, which the runtime evaluates per test.
// YAML aliases and `!fixture name` become `ExprAlias`es that share their
// target, and a `!factory` inside `fixtures` becomes an `ExprFactory`.

import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  type CollectionTag,
  type Document,
  type LineCounter,
  type Node,
  type ScalarTag,
} from "yaml";

/** 1-based, as editors and stack traces count. */
export interface Location {
  line: number;
  column: number;
}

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

/** A YAML alias or `!fixture name`. `location` is the reference's own. */
export interface ExprAlias {
  kind: "alias";
  target: Expr;
  location: Location;
}

/** `func` called with `args` once per test that uses it. */
export interface ExprFactory {
  kind: "factory";
  func: ModuleRef;
  args: ExprArray;
  location: Location;
}

export type Expr = ExprValue | ExprMap | ExprArray | ExprAlias | ExprFactory;

const FIXTURE = "!fixture";
const FACTORY = "!factory";

/** Keeps `!fixture name` a plain scalar for `buildExpr` to resolve. */
export const fixtureTag: ScalarTag = {
  tag: FIXTURE,
  resolve: (name) => name,
};

/** Keeps `!factory` a tagged map for `buildExpr` to resolve. */
export const factoryTag: CollectionTag = {
  tag: FACTORY,
  collection: "map",
  resolve: (map) => map,
};

export interface BuildHooks {
  ref(text: string): ModuleRef;
  fail(location: Location, message: string): never;
}

/** The expression for `doc`, whose root holds the `fixtures` map if any. */
export function buildExpr(
  doc: Document,
  lineCounter: LineCounter,
  { ref, fail }: BuildHooks,
): Expr {
  const locate = (node: Node): Location => {
    const { line, col } = lineCounter.linePos(node.range?.[0] ?? 0);
    return { line, column: col };
  };

  const root = doc.contents;
  const definitions: unknown = isMap(root)
    ? root.get("fixtures", true)
    : undefined;
  const fixtures = new Map<string, Expr>();
  const resolving: Array<string> = [];
  const built = new Map<Node, Expr>();
  const building = new Set<Node>();

  const fixture = (reference: Node): Expr => {
    if (!isScalar(reference) || typeof reference.value !== "string") {
      return fail(locate(reference), `${FIXTURE} takes a fixture name`);
    }
    return fixtureNamed(reference.value, locate(reference));
  };

  const fixtureNamed = (name: string, location: Location): Expr => {
    const done = fixtures.get(name);
    if (done) return done;
    if (resolving.includes(name)) {
      return fail(
        location,
        `fixtures form a cycle: ${[...resolving, name].join(" -> ")}`,
      );
    }

    const definition = isMap(definitions)
      ? definitions.get(name, true)
      : undefined;
    if (!isNode(definition)) return fail(location, `no fixture named ${name}`);

    resolving.push(name);
    const expr = build(definition, true);
    resolving.pop();
    fixtures.set(name, expr);
    return expr;
  };

  const factory = (node: Node, inFixtures: boolean): ExprFactory => {
    const location = locate(node);
    if (!inFixtures)
      return fail(location, `${FACTORY} only works inside fixtures`);
    if (!isMap(node)) {
      return fail(location, `${FACTORY} takes a map with call and args`);
    }

    const fields = new Map<string, Expr>();
    for (const pair of node.items) {
      const key = isScalar(pair.key) ? String(pair.key.value) : "";
      if (key !== "call" && key !== "args") {
        return fail(location, `${FACTORY} takes only call and args`);
      }
      fields.set(key, valueOf(pair.value, pair.key as Node, true));
    }

    const call = fields.get("call");
    const callValue = call && deref(call);
    if (callValue?.kind !== "value" || typeof callValue.value !== "string") {
      return fail(location, `${FACTORY} needs call: path#export`);
    }

    const argsExpr = fields.get("args");
    const args: Expr = argsExpr
      ? deref(argsExpr)
      : { kind: "array", items: [], location };
    if (args.kind !== "array") {
      return fail(args.location, `${FACTORY} args must be a list`);
    }

    return { kind: "factory", func: ref(callValue.value), args, location };
  };

  const valueOf = (value: unknown, parent: Node, inFixtures: boolean): Expr =>
    isNode(value)
      ? build(value, inFixtures)
      : { kind: "value", value: null, location: locate(parent) };

  const map = (node: Node, inFixtures: boolean): ExprMap => {
    if (!isMap(node)) throw new TypeError("expected a map");
    const entries = new Map<string, Expr>();
    const merged: Array<Expr> = [];

    for (const pair of node.items) {
      const key = pair.key as Node;
      if (isScalar(key) && typeof key.value === "symbol") {
        merged.push(valueOf(pair.value, key, inFixtures));
        continue;
      }
      if (!isScalar(key)) return fail(locate(key), "map keys must be scalars");

      const name = String(key.value);
      entries.set(
        name,
        node === definitions
          ? fixtureNamed(name, locate(key))
          : valueOf(pair.value, key, inFixtures),
      );
    }

    for (const source of merged) {
      const target = deref(source);
      const sources =
        target.kind === "array" ? target.items.map(deref) : [target];
      for (const from of sources) {
        if (from.kind !== "map") {
          return fail(from.location, "a merge key takes maps");
        }
        for (const [key, value] of from.entries) {
          if (!entries.has(key)) entries.set(key, value);
        }
      }
    }

    return { kind: "map", entries, location: locate(node) };
  };

  const build = (node: Node, inFixtures: boolean): Expr => {
    const location = locate(node);
    if (isAlias(node)) {
      const target = node.resolve(doc);
      if (!target) return fail(location, `unknown alias *${node.source}`);
      return { kind: "alias", target: build(target, inFixtures), location };
    }

    const done = built.get(node);
    if (done) return done;
    if (building.has(node)) return fail(location, "an alias refers to itself");
    building.add(node);

    let expr: Expr;
    if (node.tag === FIXTURE) {
      expr = { kind: "alias", target: fixture(node), location };
    } else if (node.tag === FACTORY) {
      expr = factory(node, inFixtures);
    } else if (isMap(node)) {
      expr = map(node, inFixtures);
    } else if (isSeq(node)) {
      expr = {
        kind: "array",
        items: node.items.map((item) => valueOf(item, node, inFixtures)),
        location,
      };
    } else {
      expr = {
        kind: "value",
        value: isScalar(node) ? node.value : null,
        location,
      };
    }

    building.delete(node);
    built.set(node, expr);
    return expr;
  };

  return isNode(root)
    ? build(root, false)
    : { kind: "value", value: null, location: { line: 1, column: 1 } };
}

/** Follows aliases to what they name. */
export function deref(expr: Expr): Expr {
  while (expr.kind === "alias") expr = expr.target;
  return expr;
}

/** The expression at `path`, following aliases on the way but not at it. */
export function exprAt(
  root: Expr,
  path: Array<string | number>,
): Expr | undefined {
  let expr: Expr | undefined = root;
  for (const key of path) {
    const target = deref(expr);
    if (target.kind === "map" && typeof key === "string") {
      expr = target.entries.get(key);
    } else if (target.kind === "array" && typeof key === "number") {
      expr = target.items[key];
    } else {
      return undefined;
    }
    if (expr === undefined) return undefined;
  }
  return expr;
}

/** `expr` as plain data for checking its shape; factories stay as they are. */
export function staticValue(expr: Expr): unknown {
  switch (expr.kind) {
    case "value":
      return expr.value;
    case "map":
      return Object.fromEntries(
        [...expr.entries].map(([key, value]) => [key, staticValue(value)]),
      );
    case "array":
      return expr.items.map(staticValue);
    case "alias":
      return staticValue(expr.target);
    case "factory":
      return expr;
  }
}
