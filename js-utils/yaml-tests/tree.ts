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
import {
  z,
  ZodFirstPartyTypeKind as Kind,
  type AnyZodObject,
  type ArrayCardinality,
  type ZodArray,
  type ZodObject,
  type ZodOptional,
  type ZodRawShape,
  type ZodErrorMap,
  type ZodRecord,
  type ZodTypeAny,
  type UnknownKeysParam,
  type ZodUnknown,
} from "zod";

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

/** Where `expectShape` puts the location of each object it reads. */
export const LOCATION = Symbol("location");

export interface Located {
  readonly [LOCATION]: Location;
}

type OptionalKeys<T extends ZodRawShape> = {
  [K in keyof T]: T[K] extends ZodOptional<ZodTypeAny> ? K : never;
}[keyof T];

type ReadObject<T extends ZodRawShape> = {
  [K in Exclude<keyof T, OptionalKeys<T>>]: Read<T[K]>;
} & { [K in OptionalKeys<T>]?: Read<T[K]> };

/**
 * What `expectShape` reads for `S`: `z.infer`, except `z.unknown()` keeps the
 * node, an object is `Located`, and a record is a `Map` in the file's order.
 */
export type Read<S extends ZodTypeAny> = S extends ZodUnknown
  ? Node
  : S extends ZodOptional<infer T>
    ? Read<T> | undefined
    : S extends ZodObject<infer T, UnknownKeysParam>
      ? { [K in keyof ReadObject<T>]: ReadObject<T>[K] } & Located
      : S extends ZodArray<infer T, ArrayCardinality>
        ? Array<Read<T>>
        : S extends ZodRecord<infer K, infer T>
          ? Map<z.infer<K>, Read<T>>
          : z.infer<S>;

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
   * What `node` reads to as `schema`, failing where the file doesn't fit it.
   * Objects (`strict` ones fail on keys they don't name), arrays, records,
   * `optional` and `unknown` follow the tree; any other schema parses a
   * scalar's value. A root object's fields are named by key, anything deeper
   * by its path.
   */
  expectShape<S extends ZodTypeAny>(
    node: Node,
    what: string,
    schema: S,
  ): Read<S> {
    return this.read(node, what, schema, true) as Read<S>;
  }

  /** `expectShape`, for a map already decomposed. */
  readShape<S extends AnyZodObject>(
    map: MapNode,
    what: string,
    schema: S,
  ): Read<S> {
    return this.readObject(map, what, schema, true) as Read<S>;
  }

  private read(
    node: Node,
    what: string,
    schema: ZodTypeAny,
    root = false,
  ): unknown {
    const def = schema._def;
    switch (def.typeName as Kind) {
      case Kind.ZodUnknown:
        return node;
      case Kind.ZodOptional:
        return this.read(node, what, def.innerType, root);
      case Kind.ZodObject:
        return this.readObject(
          this.expectMap(node, what),
          what,
          schema as AnyZodObject,
          root,
        );
      case Kind.ZodArray: {
        if (def.maxLength || def.exactLength) {
          unsupported("array lengths other than min");
        }
        const { items, location } = this.expectList(node, what);
        const min: { value: number; message?: string } | null = def.minLength;
        if (min && items.length < min.value) {
          this.fail(
            location,
            min.message ??
              (min.value === 1
                ? `${what} must not be empty`
                : `${what} needs at least ${min.value} items`),
          );
        }
        return items.map((item, index) =>
          this.read(item, `${what}[${index}]`, def.type),
        );
      }
      case Kind.ZodRecord: {
        const { entries } = this.expectMap(node, what);
        const result = new Map<unknown, unknown>();
        for (const [key, value] of entries) {
          result.set(
            this.parse(value, `a key of ${what}`, def.keyType, key),
            this.read(value, `${what}[${key}]`, def.valueType),
          );
        }
        return result;
      }
      default: {
        const { node: target } = this.resolve(node);
        if (isScalar(target)) {
          return this.parse(node, what, schema, target.value);
        }
        // For zod's message; the schema can't take a container here.
        this.parse(node, what, schema, isMap(target) ? {} : []);
        return unsupported(`${def.typeName} that takes a map or a list`);
      }
    }
  }

  private readObject(
    map: MapNode,
    what: string,
    schema: AnyZodObject,
    root: boolean,
  ): unknown {
    const { unknownKeys, catchall } = schema._def;
    if (unknownKeys === "passthrough") unsupported("passthrough");
    if (catchall._def.typeName !== Kind.ZodNever) unsupported("catchall");
    const shape = schema.shape as ZodRawShape;
    if (unknownKeys === "strict") {
      for (const [key, value] of map.entries) {
        if (!Object.hasOwn(shape, key)) {
          this.fail(this.locate(value), `${what} doesn't take ${key}`);
        }
      }
    }

    const fields: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(shape)) {
      const value = map.entries.get(key);
      if (value !== undefined) {
        fields[key] = this.read(value, root ? key : `${what}.${key}`, field);
        continue;
      }
      if (field._def.typeName === Kind.ZodOptional) continue;
      const absent = CONTAINERS.has(field._def.typeName)
        ? undefined
        : field.safeParse(undefined);
      if (!absent?.success) this.fail(map.location, `${what} needs ${key}`);
      if (absent.data !== undefined) fields[key] = absent.data;
    }
    Object.defineProperty(fields, LOCATION, { value: map.location });
    return fields;
  }

  /** `value` parsed by `schema`, failing at `node` otherwise. */
  private parse(
    node: Node,
    what: string,
    schema: ZodTypeAny,
    value: unknown,
  ): unknown {
    const result = schema.safeParse(value, { errorMap: messages(what) });
    if (result.success) return result.data;
    return this.fail(this.locate(node), result.error.issues[0].message);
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

const CONTAINERS = new Set<string>([
  Kind.ZodUnknown,
  Kind.ZodOptional,
  Kind.ZodObject,
  Kind.ZodArray,
  Kind.ZodRecord,
]);

const EXPECTED: Record<string, string> = {
  string: "a string",
  number: "a number",
  boolean: "true or false",
  null: "null",
};

/** zod's messages for a value, in the reader's style. */
const messages =
  (what: string): ZodErrorMap =>
  (issue, { defaultError }) => {
    switch (issue.code) {
      case "invalid_type":
        return {
          message: `${what} must be ${EXPECTED[issue.expected] ?? issue.expected}`,
        };
      case "invalid_enum_value":
        return {
          message: `${what} must be one of ${issue.options.join(", ")}`,
        };
      case "invalid_literal":
        return { message: `${what} must be ${JSON.stringify(issue.expected)}` };
      case "invalid_union": {
        const expected = issue.unionErrors.flatMap(({ issues: [first] }) =>
          first?.code === "invalid_type"
            ? [EXPECTED[first.expected] ?? first.expected]
            : [],
        );
        if (expected.length === issue.unionErrors.length) {
          return { message: `${what} must be ${expected.join(" or ")}` };
        }
        break;
      }
      case "invalid_string":
        if (issue.validation === "regex") {
          return { message: `${what} doesn't match its pattern` };
        }
        break;
      case "too_small":
        if (issue.type === "string") {
          return {
            message:
              issue.minimum === 1
                ? `${what} must not be empty`
                : `${what} needs at least ${issue.minimum} characters`,
          };
        }
        break;
    }
    return { message: `${what}: ${defaultError}` };
  };

/** For schema parts `expectShape` would otherwise misread or ignore. */
function unsupported(part: string): never {
  throw new Error(`expectShape doesn't take ${part}`);
}
