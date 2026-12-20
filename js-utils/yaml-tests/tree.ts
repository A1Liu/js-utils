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

export const CALL = "!call";
export const FROM = "!from";

/** Keeps `!from id.path` a plain scalar for the expression builder. */
export const fromTag: ScalarTag = {
  tag: FROM,
  resolve: (path) => path,
};

/** Keeps `!call` a tagged map for the expression builder. */
export const callTag: CollectionTag = {
  tag: CALL,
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

  /** `unalias`, for structure: `!call` and `!from` only go in expressions. */
  resolve(node: Node): { node: Node; location: Location } {
    const { node: target, location } = this.unalias(node);
    if (target.tag === CALL) {
      return this.fail(location, `${CALL} only works in fixtures`);
    }
    if (target.tag === FROM) {
      return this.fail(
        location,
        `${FROM} only works in args, expectations, fixtures and defaults`,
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
    const own = new Map<string, Node>();
    for (const { key, value } of map.items) {
      if (!isScalar(key)) {
        const at = isNode(key) ? key : (map as Node);
        return this.fail(this.locate(at), "map keys must be scalars");
      }
      if (typeof key.value !== "symbol") {
        own.set(String(key.value), this.child(value, key));
      }
    }

    // In the order they're written, merged keys where the merge is, so a
    // fixture's place among the ones above it doesn't depend on how it got in.
    const entries = new Map<string, Node>();
    for (const { key, value } of map.items) {
      const name = (key as Scalar).value;
      if (typeof name !== "symbol") {
        if (!entries.has(String(name))) {
          entries.set(String(name), own.get(String(name))!);
        }
        continue;
      }
      const source = this.child(value, key as Scalar);
      const { node: target } = this.unalias(source);
      const maps = isSeq(target)
        ? target.items.map((item) => this.child(item, target))
        : [source];
      for (const merged of maps) {
        const { node: from, location } = this.unalias(merged);
        if (!isMap(from) || from.tag === CALL) {
          return this.fail(location, "a merge takes maps");
        }
        for (const [key, value] of this.entriesOf(from)) {
          if (!entries.has(key)) entries.set(key, own.get(key) ?? value);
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
