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

type ScalarType = "string" | "boolean";
type FieldType = ScalarType | `${ScalarType} | null` | "unknown";

/** A field's type; `unknown` keeps the node. A trailing `?` allows it to be absent. */
export type Field = FieldType | `${FieldType}?`;

export type Shape = Record<string, Field>;

type FieldValue<F> = F extends `${infer T}?`
  ? FieldValue<T> | undefined
  : F extends "string"
    ? string
    : F extends "boolean"
      ? boolean
      : F extends `${infer T} | null`
        ? FieldValue<T> | null
        : F extends "unknown"
          ? Node
          : never;

export type Shaped<S extends Shape> = { [K in keyof S]: FieldValue<S[K]> };

export const FIXTURE = "!fixture";
export const FACTORY = "!factory";

/** Keeps `!fixture name` a plain scalar for the expression builder. */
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
  constructor(
    private readonly file: string,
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

  /**
   * The node behind `node`'s alias, if any, and where `node` is, so a failure
   * points at the use rather than the anchor.
   */
  resolve(node: Node): { node: Node; location: Location } {
    const location = this.locate(node);
    const target = isAlias(node) ? this.aliased(node) : node;
    if (target.tag === FIXTURE || target.tag === FACTORY) {
      return this.fail(
        location,
        `${target.tag} only works in args, params, expectations and fixtures`,
      );
    }
    return { node: target, location };
  }

  decompose(node: Node): MapNode | ListNode {
    const { node: target, location } = this.resolve(node);
    if (isMap(target)) return { location, entries: this.entriesOf(target) };
    if (isSeq(target)) {
      return {
        location,
        items: target.items.map((item) => this.child(item, target)),
      };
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

  /**
   * The map `node` refers to, with each field checked against `shape`. Fails on
   * a key `shape` doesn't name, a missing field that isn't optional, or a field
   * of the wrong type.
   */
  expectShape<S extends Shape>(node: Node, what: string, shape: S): Shaped<S> {
    const map = this.expectMap(node, what);
    this.expectKeys(map, Object.keys(shape), what);

    const fields: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(shape)) {
      const optional = field.endsWith("?");
      const value = map.entries.get(key);
      if (value === undefined) {
        if (!optional) this.fail(map.location, `${what} needs ${key}`);
        continue;
      }
      fields[key] = this.expectField(
        value,
        (optional ? field.slice(0, -1) : field) as FieldType,
        key,
      );
    }
    return fields as Shaped<S>;
  }

  private expectField(node: Node, type: FieldType, what: string): unknown {
    if (type === "unknown") return node;
    const [scalar, nullable] = type.split(" | ");
    if (nullable) {
      const { node: target } = this.resolve(node);
      if (isScalar(target) && target.value === null) return null;
    }
    return scalar === "string"
      ? this.expectString(node, what)
      : this.expectBoolean(node, what);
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
    const { entries, merges } = this.pairsOf(map);
    for (const source of merges) {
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

  /** `map`'s own entries, and the values of its merge keys. */
  pairsOf(map: YAMLMap): { entries: Map<string, Node>; merges: Array<Node> } {
    const entries = new Map<string, Node>();
    const merges: Array<Node> = [];
    for (const { key, value } of map.items) {
      if (!isScalar(key)) {
        const at = isNode(key) ? key : (map as Node);
        return this.fail(this.locate(at), "map keys must be scalars");
      }
      if (typeof key.value === "symbol") merges.push(this.child(value, key));
      else entries.set(String(key.value), this.child(value, key));
    }
    return { entries, merges };
  }

  /** `value`, or a null scalar at `parent` where the value is empty. */
  child(value: unknown, parent: Node): Node {
    if (isNode(value)) return value;
    const empty = new Scalar(null);
    empty.range = parent.range;
    return empty;
  }
}
