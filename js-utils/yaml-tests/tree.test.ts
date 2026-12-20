import { describe, expect, it } from "vitest";
import { LineCounter, parseDocument, type Node } from "yaml";
import { z } from "zod";
import {
  callTag,
  fromTag,
  LOCATION,
  TreeReader,
  YamlTestsError,
  type ListNode,
  type MapNode,
} from "./tree.js";

const read = (source: string) => {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, {
    merge: true,
    lineCounter,
    customTags: [callTag, fromTag],
  });
  const reader = new TreeReader("x.yaml", doc, lineCounter);
  const root = reader.expectMap(doc.contents as Node, "root");
  return { reader, root };
};

const at = (map: MapNode, key: string): Node => map.entries.get(key)!;

describe("TreeReader", () => {
  it("decomposes maps and lists into child nodes", () => {
    const { reader, root } = read("a: { b: 1 }\nc: [1, 2]\n");

    const a = reader.decompose(at(root, "a")) as MapNode;
    const c = reader.decompose(at(root, "c")) as ListNode;

    expect([...a.entries.keys()]).toEqual(["b"]);
    expect(c.items).toHaveLength(2);
    expect(c.location).toEqual({ line: 2, column: 4 });
  });

  it("follows aliases, located at the alias", () => {
    const { reader, root } = read("base: &base { y: 2 }\nviaAlias: *base\n");

    const alias = reader.expectMap(at(root, "viaAlias"), "it");

    expect([...alias.entries.keys()]).toEqual(["y"]);
    expect(alias.location).toEqual({ line: 2, column: 11 });
  });

  it.each([
    [
      "inside its own anchor",
      "a: &x [*x]",
      /x\.yaml:1:8: an alias refers to itself/,
    ],
    ["to an unknown anchor", "a: [*nope]", /x\.yaml:1:5: unknown alias/],
  ])("fails on an alias %s", (_, source, message) => {
    const { reader, root } = read(source);
    const [alias] = reader.expectList(at(root, "a"), "a").items;

    expect(() => reader.unalias(alias)).toThrow(message);
  });

  it("applies merge keys, with explicit keys winning", () => {
    const { reader, root } = read(
      "base: &base { a: 1, b: 1 }\nm:\n  <<: *base\n  b: 2\n",
    );

    const m = reader.expectMap(at(root, "m"), "m");
    const b = reader.expectShape(at(m, "b"), "b", z.number());

    expect([...m.entries.keys()].sort()).toEqual(["a", "b"]);
    expect(b).toBe(2);
  });

  it("reads an empty value as null", () => {
    const { reader, root } = read("a:\n");

    expect(reader.expectShape(at(root, "a"), "a", z.null())).toBeNull();
  });

  it.each([
    ["a scalar", "a: 1", /x\.yaml:1:4: expected a map or a list/],
    ["a call", "a: !call { call: f }", /!call only works in fixtures/],
    [
      "a step output",
      "a: !from step",
      /!from only works in args, expectations, fixtures and defaults/,
    ],
  ])("fails to decompose %s", (_, source, message) => {
    const { reader, root } = read(source);

    expect(() => reader.decompose(at(root, "a"))).toThrow(YamlTestsError);
    expect(() => reader.decompose(at(root, "a"))).toThrow(message);
  });

  it("reads a map into the fields its schema names", () => {
    const { reader, root } = read("a: { name: x, flag: true, rest: [1] }\n");

    const shaped = reader.expectShape(
      at(root, "a"),
      "a",
      z.object({
        name: z.string(),
        flag: z.boolean().optional(),
        missing: z.string().optional(),
        rest: z.unknown(),
      }),
    );

    expect(shaped).toEqual({ name: "x", flag: true, rest: expect.anything() });
    expect(shaped[LOCATION]).toEqual({ line: 1, column: 4 });
    expect(reader.expectList(shaped.rest, "rest").items).toHaveLength(1);
  });

  it("ignores keys its schema doesn't name unless strict", () => {
    const { reader, root } = read("a: { name: x, extra: 1 }\n");
    const shape = z.object({ name: z.string() });

    expect(reader.expectShape(at(root, "a"), "a", shape)).toEqual({
      name: "x",
    });
    expect(() =>
      reader.expectShape(at(root, "a"), "a", shape.strict()),
    ).toThrow(/x\.yaml:1:22: a doesn't take extra/);
  });

  it("reads nested objects, lists and records in one schema", () => {
    const { reader, root } = read(`
a:
  tests: { call: ./m.ts }
  calls:
    ./m.ts#f: { args: [1] }
    ./m.ts#g: {}
  modes: [run, skip]
`);

    const shaped = reader.expectShape(
      at(root, "a"),
      "defaults",
      z
        .object({
          tests: z.object({ call: z.string() }).strict().optional(),
          calls: z.record(z.object({ args: z.unknown().optional() }).strict()),
          modes: z.array(z.enum(["run", "skip"])).nonempty(),
        })
        .strict(),
    );

    expect(shaped.tests).toEqual({ call: "./m.ts" });
    expect([...shaped.calls.keys()]).toEqual(["./m.ts#f", "./m.ts#g"]);
    const f = shaped.calls.get("./m.ts#f")!;
    expect(f[LOCATION]).toEqual({ line: 5, column: 15 });
    expect(reader.expectList(f.args!, "args").items).toHaveLength(1);
    expect(shaped.calls.get("./m.ts#g")).toEqual({});
    expect(shaped.modes).toEqual(["run", "skip"]);
  });

  it("follows aliases and merge keys at every depth", () => {
    const { reader, root } = read(`
base: &base { name: x, flag: true }
names: &names [a, b]
a:
  inner:
    <<: *base
    flag: false
  list: *names
  byKey: { k: *base }
`);
    const inner = z.object({ name: z.string(), flag: z.boolean() });

    const shaped = reader.expectShape(
      at(root, "a"),
      "a",
      z.object({
        inner,
        list: z.array(z.string()),
        byKey: z.record(inner),
      }),
    );

    expect(shaped.inner).toEqual({ name: "x", flag: false });
    expect(shaped.list).toEqual(["a", "b"]);
    expect(shaped.byKey.get("k")).toEqual({ name: "x", flag: true });
    expect(shaped.byKey.get("k")![LOCATION]).toEqual({ line: 9, column: 15 });
  });

  it.each([
    [
      "a missing field",
      "a: { }",
      z.object({ name: z.string() }),
      /x\.yaml:1:4: a needs name/,
    ],
    [
      "a wrong type",
      "a: { flag: yes }",
      z.object({ flag: z.boolean() }),
      /x\.yaml:1:12: flag must be true or false/,
    ],
    [
      "null where it isn't allowed",
      "a: { name: ~ }",
      z.object({ name: z.string() }),
      /name must be a string/,
    ],
    [
      "an empty string where it takes min(1)",
      "a: { name: '' }",
      z.object({ name: z.string().min(1) }),
      /x\.yaml:1:12: name must not be empty/,
    ],
    [
      "a map where it takes a scalar",
      "a: { b: { c: 1 } }",
      z.object({ b: z.union([z.string(), z.boolean()]) }),
      /x\.yaml:1:9: b must be a string or true or false/,
    ],
    [
      "a scalar",
      "a: 1",
      z.object({ name: z.string() }),
      /expected a map or a list/,
    ],
    [
      "a missing field at depth",
      "a: { b: { c: {} } }",
      z.object({ b: z.object({ c: z.object({ d: z.string() }) }) }),
      /x\.yaml:1:14: b\.c needs d/,
    ],
    [
      "an unknown key at depth",
      "a: { b: { c: 1, e: 2 } }",
      z.object({ b: z.object({ c: z.unknown() }).strict() }),
      /x\.yaml:1:20: b doesn't take e/,
    ],
    [
      "a list item",
      "a: { b: [x, true] }",
      z.object({ b: z.array(z.string()) }),
      /x\.yaml:1:13: b\[1\] must be a string/,
    ],
    [
      "a record entry",
      "a: { b: { k: { c: 1 } } }",
      z.object({ b: z.record(z.object({ c: z.boolean() })) }),
      /x\.yaml:1:19: b\[k\]\.c must be true or false/,
    ],
    [
      "an empty list",
      "a: { b: [] }",
      z.object({ b: z.array(z.unknown()).nonempty() }),
      /x\.yaml:1:9: b must not be empty/,
    ],
    [
      "a short list",
      "a: { b: [1] }",
      z.object({ b: z.array(z.unknown()).min(2) }),
      /b needs at least 2 items/,
    ],
    [
      "a list where it wants a map",
      "a: { b: [1] }",
      z.object({ b: z.object({}) }),
      /x\.yaml:1:9: b must be a map/,
    ],
    [
      "a value outside an enum",
      "a: { b: walk }",
      z.object({ b: z.enum(["run", "skip"]) }),
      /x\.yaml:1:9: b must be one of run, skip/,
    ],
    [
      "a different literal",
      "a: { b: false }",
      z.object({ b: z.literal(true) }),
      /x\.yaml:1:9: b must be true/,
    ],
    [
      "a value against a schema's own message",
      "a: { b: 1 }",
      z.object({ b: z.string({ message: "b is words" }) }),
      /x\.yaml:1:9: b is words/,
    ],
    [
      "a string not matching its regex",
      "a: { b: 'x y' }",
      z.object({ b: z.string().regex(/^\w+$/, "b is one word") }),
      /x\.yaml:1:9: b is one word/,
    ],
    [
      "a record key not matching its regex",
      "a: { 'x y': 1 }",
      z.record(z.string().regex(/^\w+$/), z.unknown()),
      /x\.yaml:1:13: a key of a doesn't match its pattern/,
    ],
    [
      "a required unknown",
      "a: { b: 1 }",
      z.object({ b: z.unknown(), c: z.unknown() }),
      /x\.yaml:1:4: a needs c/,
    ],
    [
      "an alias to the wrong type, at the alias",
      "base: &base 1\na: { b: *base }",
      z.object({ b: z.object({}) }),
      /x\.yaml:2:9: expected a map or a list/,
    ],
    [
      "an error inside an anchored node, at that node",
      "base: &base { c: 1 }\na: { b: *base }",
      z.object({ b: z.object({ c: z.string() }) }),
      /x\.yaml:1:18: b\.c must be a string/,
    ],
  ] as const)("expectShape fails on %s", (_, source, schema, message) => {
    const { reader, root } = read(source);

    expect(() => reader.expectShape(at(root, "a"), "a", schema)).toThrow(
      YamlTestsError,
    );
    expect(() => reader.expectShape(at(root, "a"), "a", schema)).toThrow(
      message,
    );
  });

  it("matches a global regex the same way every time", () => {
    const { reader, root } = read("a: { ab: 1, ac: 2 }\n");
    const schema = z.record(z.string().regex(/^a/g), z.unknown());

    expect([...reader.expectShape(at(root, "a"), "a", schema).keys()]).toEqual([
      "ab",
      "ac",
    ]);
  });

  it("parses scalars, and absent fields, with zod", () => {
    const { reader, root } = read(
      "a: { n: 3, maybe: ~, either: true, empty: '', upper: x, keyed: { k: 1 } }\n",
    );

    const shaped = reader.expectShape(
      at(root, "a"),
      "a",
      z.object({
        n: z.number().int(),
        maybe: z.string().nullable(),
        either: z.union([z.string(), z.boolean()]),
        empty: z.string(),
        upper: z.string().transform((value) => value.toUpperCase()),
        keyed: z.record(z.enum(["k"]), z.number()),
        fallback: z.string().default("d"),
      }),
    );

    expect(shaped).toEqual({
      n: 3,
      maybe: null,
      either: true,
      empty: "",
      upper: "X",
      keyed: new Map([["k", 1]]),
      fallback: "d",
    });
  });

  it.each([
    ["passthrough", "a: {}", z.object({}).passthrough(), /passthrough/],
    ["a catchall", "a: {}", z.object({}).catchall(z.string()), /catchall/],
    ["an array max", "a: [1]", z.array(z.unknown()).max(2), /other than min/],
    [
      "a union that takes a map",
      "a: {}",
      z.union([z.string(), z.record(z.unknown())]),
      /ZodUnion that takes a map or a list/,
    ],
  ])("expectShape throws on %s", (_, source, schema, message) => {
    const { reader, root } = read(source);

    expect(() => reader.expectShape(at(root, "a"), "a", schema)).toThrow(
      message,
    );
    expect(() => reader.expectShape(at(root, "a"), "a", schema)).not.toThrow(
      YamlTestsError,
    );
  });
});
