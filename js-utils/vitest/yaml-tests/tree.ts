// Reads a `*.test.yaml` document top-down. `decompose` splits a node into a
// map or a list of child nodes, following aliases, `!fixture`s and merge keys,
// and the `expect*` helpers check a node's shape or read a leaf.

import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  Scalar,
  type CollectionTag,
  type Document,
  type LineCounter,
  type Node,
  type ScalarTag,
  type YAMLMap,
} from "yaml";

/** 1-based, as editors and stack traces count. */
export interface Location {
  line: number;
  column: number;
}

export interface MapNode {
  location: Location;
  entries: Map<string, Node>;
}

export interface ListNode {
  location: Location;
  items: Array<Node>;
}

export const FIXTURE = "!fixture";
export const FACTORY = "!factory";

/** Keeps `!fixture name` a plain scalar for the reader to resolve. */
export const fixtureTag: ScalarTag = {
  tag: FIXTURE,
  resolve: (name) => name,
};

/** Keeps `!factory` a tagged map for the expression builder. */
export const factoryTag: CollectionTag = {
  tag: FACTORY,
  collection: "map",
  resolve: (map) => map,
};

export class YamlTestsError extends Error {
  override name = "YamlTestsError";
}

export class TreeReader {
  /** The `fixtures` map's definitions, by name. */
  fixtures = new Map<string, Node>();

  constructor(
    readonly file: string,
    private readonly doc: Document,
    private readonly lineCounter: LineCounter,
  ) {}

  locate(node: Node): Location {
    const { line, col } = this.lineCounter.linePos(node.range?.[0] ?? 0);
    return { line, column: col };
  }

  fail(location: Location, message: string): never {
    throw new YamlTestsError(
      `${this.file}:${location.line}:${location.column}: ${message}`,
    );
  }

  /** What a YAML alias points at. */
  aliased(node: Node): Node {
    const target = isAlias(node) ? node.resolve(this.doc) : undefined;
    return target ?? this.fail(this.locate(node), "unknown alias");
  }

  /** The definition `!fixture name` names. */
  fixture(reference: Node): { name: string; definition: Node } {
    if (!isScalar(reference) || typeof reference.value !== "string") {
      return this.fail(
        this.locate(reference),
        `${FIXTURE} takes a fixture name`,
      );
    }
    const name = reference.value;
    const definition = this.fixtures.get(name);
    if (!definition) {
      return this.fail(this.locate(reference), `no fixture named ${name}`);
    }
    return { name, definition };
  }

  /**
   * The node `node` refers to through aliases and `!fixture`s, and where the
   * first reference is, so a failure points at the use rather than the
   * definition.
   */
  resolve(node: Node): { node: Node; location: Location } {
    const location = this.locate(node);
    const seen = new Set<Node>();
    for (;;) {
      if (seen.has(node)) this.fail(location, "a reference refers to itself");
      seen.add(node);
      if (isAlias(node)) node = this.aliased(node);
      else if (node.tag === FIXTURE) node = this.fixture(node).definition;
      else return { node, location };
    }
  }

  decompose(node: Node): MapNode | ListNode {
    const { node: target, location } = this.resolve(node);
    if (target.tag !== FACTORY) {
      if (isMap(target)) return { location, entries: this.entriesOf(target) };
      if (isSeq(target)) {
        return {
          location,
          items: target.items.map((item) => this.child(item, target)),
        };
      }
    }
    return this.fail(location, "expected a map or a list");
  }

  expectMap(node: Node, what: string): MapNode {
    const decomposed = this.decompose(node);
    if ("entries" in decomposed) return decomposed;
    return this.fail(decomposed.location, `${what} must be a map`);
  }

  expectList(node: Node, what: string): ListNode {
    const decomposed = this.decompose(node);
    if ("items" in decomposed) return decomposed;
    return this.fail(decomposed.location, `${what} must be a list`);
  }

  /** The scalar `node` refers to, failing with `message` otherwise. */
  expectScalar(node: Node, message: string): Scalar {
    const { node: target, location } = this.resolve(node);
    return isScalar(target) ? target : this.fail(location, message);
  }

  expectString(node: Node, what: string): string {
    const { value } = this.expectScalar(node, `${what} must be a string`);
    if (typeof value === "string" && value !== "") return value;
    return this.fail(this.locate(node), `${what} must be a string`);
  }

  expectBoolean(node: Node, what: string): boolean {
    const { value } = this.expectScalar(node, `${what} must be true or false`);
    if (typeof value === "boolean") return value;
    return this.fail(this.locate(node), `${what} must be true or false`);
  }

  /** Fails on the first key of `map` that isn't in `allowed`. */
  expectKeys(map: MapNode, allowed: Array<string>, what: string): void {
    for (const [key, value] of map.entries) {
      if (!allowed.includes(key)) {
        this.fail(this.locate(value), `${what} has an unknown key ${key}`);
      }
    }
  }

  /** `map`'s entries, with merge keys applied. Explicit keys win. */
  entriesOf(map: YAMLMap): Map<string, Node> {
    const entries = new Map<string, Node>();
    const merged: Array<Node> = [];

    for (const { key, value } of map.items) {
      if (!isScalar(key)) {
        const at = isNode(key) ? key : (map as Node);
        return this.fail(this.locate(at), "map keys must be scalars");
      }
      if (typeof key.value === "symbol") merged.push(this.child(value, key));
      else entries.set(String(key.value), this.child(value, key));
    }

    for (const source of merged) {
      const decomposed = this.decompose(source);
      const maps =
        "entries" in decomposed
          ? [decomposed]
          : decomposed.items.map((item) => this.expectMap(item, "a merge"));
      for (const from of maps) {
        for (const [key, value] of from.entries) {
          if (!entries.has(key)) entries.set(key, value);
        }
      }
    }
    return entries;
  }

  /** `value`, or a null scalar at `parent` where the value is empty. */
  child(value: unknown, parent: Node): Node {
    if (isNode(value)) return value;
    const empty = new Scalar(null);
    empty.range = parent.range;
    return empty;
  }
}
