// A `*.test.yaml` file's inputs and expectations as expressions, which the
// runtime evaluates per test. YAML aliases become `ExprAlias`es that share
// their target, `!fixture name` an `ExprFixture` the runtime looks up, and a
// `!factory` inside `fixtures` an `ExprFactory`.

import { isAlias, isMap, isScalar, isSeq, type Node, type YAMLMap } from "yaml";
import { FACTORY, FIXTURE, type Location, type TreeReader } from "./tree.js";

export type { Location } from "./tree.js";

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

/** A YAML alias. `location` is the alias's own. */
export interface ExprAlias {
  kind: "alias";
  target: Expr;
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

export type Expr =
  | ExprValue
  | ExprMap
  | ExprArray
  | ExprAlias
  | ExprFixture
  | ExprFactory;

/** Builds expressions from nodes, sharing one expression per node. */
export class ExprBuilder {
  private readonly built = new Map<Node, Expr>();
  private readonly building = new Set<Node>();

  constructor(
    private readonly reader: TreeReader,
    private readonly ref: (text: string) => ModuleRef,
  ) {}

  /** The `fixtures` map's entries, the only place factories go. */
  fixtures(definitions: Map<string, Node>): Map<string, Expr> {
    const fixtures = new Map<string, Expr>();
    for (const [name, definition] of definitions) {
      fixtures.set(name, this.node(definition, true));
    }
    return fixtures;
  }

  build(node: Node): Expr {
    return this.node(node, false);
  }

  private node(node: Node, inFixtures: boolean): Expr {
    const { reader } = this;
    const location = reader.locate(node);
    if (isAlias(node)) {
      const target = this.node(reader.aliased(node), inFixtures);
      return { kind: "alias", target, location };
    }

    const done = this.built.get(node);
    if (done) return done;
    if (this.building.has(node)) {
      return reader.fail(location, "an alias refers to itself");
    }
    this.building.add(node);

    let expr: Expr;
    if (node.tag === FIXTURE) {
      if (!isScalar(node) || typeof node.value !== "string") {
        return reader.fail(location, `${FIXTURE} takes a fixture name`);
      }
      expr = { kind: "fixture", name: node.value, location };
    } else if (node.tag === FACTORY) {
      expr = this.factory(node, inFixtures);
    } else if (isMap(node)) {
      expr = this.map(node, inFixtures);
    } else if (isSeq(node)) {
      const items = node.items.map((item) =>
        this.node(reader.child(item, node), inFixtures),
      );
      expr = { kind: "array", items, location };
    } else {
      const value = isScalar(node) ? node.value : null;
      expr = { kind: "value", value, location };
    }

    this.building.delete(node);
    this.built.set(node, expr);
    return expr;
  }

  /** A map's entries, with merge keys applied. Explicit keys win. */
  private map(node: YAMLMap, inFixtures: boolean): ExprMap {
    const { reader } = this;
    const { entries: nodes, merges } = reader.pairsOf(node);
    const entries = new Map<string, Expr>();
    for (const [key, value] of nodes) {
      entries.set(key, this.node(value, inFixtures));
    }

    for (const source of merges) {
      const target = deref(this.node(source, inFixtures));
      const maps = target.kind === "array" ? target.items.map(deref) : [target];
      for (const from of maps) {
        if (from.kind !== "map") {
          return reader.fail(from.location, "a merge takes maps");
        }
        for (const [key, value] of from.entries) {
          if (!entries.has(key)) entries.set(key, value);
        }
      }
    }
    return { kind: "map", entries, location: reader.locate(node) };
  }

  private factory(node: Node, inFixtures: boolean): ExprFactory {
    const { reader } = this;
    const location = reader.locate(node);
    if (!inFixtures) {
      return reader.fail(location, `${FACTORY} only works inside fixtures`);
    }
    if (!isMap(node)) {
      return reader.fail(location, `${FACTORY} takes a map with call and args`);
    }

    const fields = reader.pairsOf(node).entries;
    for (const key of fields.keys()) {
      if (key !== "call" && key !== "args") {
        reader.fail(location, `${FACTORY} takes only call and args`);
      }
    }
    const call = fields.get("call");
    if (!call)
      return reader.fail(location, `${FACTORY} needs call: path#export`);
    const func = this.ref(reader.expectString(call, `${FACTORY} call`));

    const args = fields.get("args");
    return {
      kind: "factory",
      func,
      args: args
        ? this.node(args, true)
        : { kind: "array", items: [], location },
      location,
    };
  }
}

/** Follows aliases to what they name. */
export function deref(expr: Expr): Expr {
  while (expr.kind === "alias") expr = expr.target;
  return expr;
}
