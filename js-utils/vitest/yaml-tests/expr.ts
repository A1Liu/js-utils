// A `*.test.yaml` file's inputs and expectations as expressions, which the
// runtime evaluates per test. YAML aliases and `!fixture name` become
// `ExprAlias`es that share their target, and a `!factory` inside `fixtures`
// becomes an `ExprFactory`.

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

/** Builds expressions from nodes, sharing one expression per node. */
export class ExprBuilder {
  private readonly built = new Map<Node, Expr>();
  private readonly building = new Set<Node>();
  private readonly fixtures = new Map<string, Expr>();
  private readonly resolving: Array<string> = [];

  /** `fixtures` holds the `fixtures` map's definitions, by name. */
  constructor(
    private readonly reader: TreeReader,
    private readonly ref: (text: string) => ModuleRef,
    private readonly definitions: Map<string, Node>,
  ) {}

  /** Builds every fixture, so a broken one fails even if no test uses it. */
  buildFixtures(): void {
    for (const [name, definition] of this.definitions) {
      this.fixture(name, this.reader.locate(definition));
    }
  }

  build(node: Node): Expr {
    return this.node(node, false);
  }

  private fixture(name: string, location: Location): Expr {
    const done = this.fixtures.get(name);
    if (done) return done;
    if (this.resolving.includes(name)) {
      return this.reader.fail(
        location,
        `fixtures form a cycle: ${[...this.resolving, name].join(" -> ")}`,
      );
    }

    this.resolving.push(name);
    const definition = this.definitions.get(name);
    if (!definition)
      return this.reader.fail(location, `no fixture named ${name}`);
    const expr = this.node(definition, true);
    this.resolving.pop();
    this.fixtures.set(name, expr);
    return expr;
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
      const target = this.fixture(node.value, location);
      expr = { kind: "alias", target, location };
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

    const argsNode = fields.get("args");
    const args: Expr = argsNode
      ? deref(this.node(argsNode, true))
      : { kind: "array", items: [], location };
    if (args.kind !== "array") {
      return reader.fail(args.location, `${FACTORY} args must be a list`);
    }
    return { kind: "factory", func, args, location };
  }
}

/** Follows aliases to what they name. */
export function deref(expr: Expr): Expr {
  while (expr.kind === "alias") expr = expr.target;
  return expr;
}

/** `expr` as plain data, leaving factories as they are. */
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
