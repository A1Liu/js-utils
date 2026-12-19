import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  Scalar,
  visit,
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

type FieldType = "string" | "boolean" | "unknown";

/** A field's type; `unknown` keeps the node. A trailing `?` allows it to be absent. */
export type Field = FieldType | `${FieldType}?`;

export type Shape = Record<string, Field>;

type FieldValue<F> = F extends `${infer T}?`
  ? FieldValue<T> | undefined
  : F extends "string"
    ? string
    : F extends "boolean"
      ? boolean
      : F extends "unknown"
        ? Node
        : never;

export interface ShapeOptions {
  /** Fail on keys the shape doesn't name. */
  strict?: boolean;
}

export type Shaped<S extends Shape> = { [K in keyof S]: FieldValue<S[K]> };

export const FIXTURE = "!fixture";
export const FACTORY = "!factory";
export const FROM = "!from";

/** Keeps `!fixture name` a plain scalar for the expression builder. */
export const fixtureTag: ScalarTag = {
  tag: FIXTURE,
  resolve: (name) => name,
};

/** Keeps `!from id.path` a plain scalar for the expression builder. */
export const fromTag: ScalarTag = {
  tag: FROM,
  resolve: (path) => path,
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

  /**
   * The node behind `node`'s alias, if any, and where `node` is, so a failure
   * points at the use rather than the anchor.
   */
  unalias(node: Node): { node: Node; location: Location } {
    const location = this.locate(node);
    if (!isAlias(node)) return { node, location };

    const target = node.resolve(this.doc);
    if (!target) return this.fail(location, "unknown alias");
    let inside = false;
    visit(target, {
      Alias: (_, alias) => {
        if (alias !== node) return;
        inside = true;
        return visit.BREAK;
      },
    });
    if (inside) return this.fail(location, "an alias refers to itself");
    return { node: target, location };
  }

  /** `unalias`, for structure: `!fixture`, `!factory` and `!from` only go in expressions. */
  resolve(node: Node): { node: Node; location: Location } {
    const { node: target, location } = this.unalias(node);
    if ([FIXTURE, FACTORY, FROM].includes(target.tag ?? "")) {
      return this.fail(
        location,
        `${target.tag} only works in args, expectations and fixtures`,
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
   * a missing field that isn't optional or a field of the wrong type; keys
   * `shape` doesn't name are ignored unless `strict`.
   */
  expectShape<S extends Shape>(
    node: Node,
    what: string,
    shape: S,
    options: ShapeOptions = {},
  ): Shaped<S> {
    return this.readShape(this.expectMap(node, what), what, shape, options);
  }

  /** `expectShape`, for a map already decomposed. */
  readShape<S extends Shape>(
    map: MapNode,
    what: string,
    shape: S,
    { strict = false }: ShapeOptions = {},
  ): Shaped<S> {
    if (strict) {
      for (const [key, value] of map.entries) {
        if (!Object.hasOwn(shape, key)) {
          this.fail(this.locate(value), `${what} doesn't take ${key}`);
        }
      }
    }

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
    return type === "string"
      ? this.expectString(node, what)
      : this.expectBoolean(node, what);
  }

  /** `map`'s entries, with merge keys applied. Explicit keys win. */
  entriesOf(map: YAMLMap): Map<string, Node> {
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

    for (const source of merges) {
      const { node: target } = this.unalias(source);
      const maps = isSeq(target)
        ? target.items.map((item) => this.child(item, target))
        : [source];
      for (const map of maps) {
        const { node: from, location } = this.unalias(map);
        if (!isMap(from) || from.tag === FACTORY) {
          return this.fail(location, "a merge takes maps");
        }
        for (const [key, value] of this.entriesOf(from)) {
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
