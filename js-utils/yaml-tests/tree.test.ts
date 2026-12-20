import { describe, expect, it } from "vitest";
import { LineCounter, parseDocument, type Node } from "yaml";
import {
  factoryTag,
  fixtureTag,
  fromTag,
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
    customTags: [fixtureTag, factoryTag, fromTag],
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
    const b = reader.expectScalar(at(m, "b"), "b");

    expect([...m.entries.keys()].sort()).toEqual(["a", "b"]);
    expect(b.value).toBe(2);
  });

  it("reads an empty value as null", () => {
    const { reader, root } = read("a:\n");

    expect(reader.expectScalar(at(root, "a"), "a").value).toBeNull();
  });

  it.each([
    ["a scalar", "a: 1", /x\.yaml:1:4: expected a map or a list/],
    [
      "a fixture reference",
      "a: !fixture f",
      /x\.yaml:1:13: !fixture only works in args, expectations and fixtures/,
    ],
    [
      "a factory",
      "a: !factory { call: f }",
      /!factory only works in args, expectations and fixtures/,
    ],
    [
      "a step output",
      "a: !from step",
      /!from only works in args, expectations and fixtures/,
    ],
  ])("fails to decompose %s", (_, source, message) => {
    const { reader, root } = read(source);

    expect(() => reader.decompose(at(root, "a"))).toThrow(YamlTestsError);
    expect(() => reader.decompose(at(root, "a"))).toThrow(message);
  });

  it("reads a map into the fields its shape names", () => {
    const { reader, root } = read("a: { name: x, flag: true, rest: [1] }\n");

    const shaped: {
      name: string;
      flag: boolean | undefined;
      missing: string | undefined;
      rest: Node;
    } = reader.expectShape(at(root, "a"), "a", {
      name: "string",
      flag: "boolean?",
      missing: "string?",
      rest: "unknown",
    });

    expect(shaped).toMatchObject({ name: "x", flag: true });
    expect(shaped.missing).toBeUndefined();
    expect(reader.expectList(shaped.rest, "rest").items).toHaveLength(1);
  });

  it("ignores keys its shape doesn't name unless strict", () => {
    const { reader, root } = read("a: { name: x, extra: 1 }\n");
    const shape = { name: "string" } as const;

    expect(reader.expectShape(at(root, "a"), "a", shape)).toEqual({
      name: "x",
    });
    expect(() =>
      reader.expectShape(at(root, "a"), "a", shape, { strict: true }),
    ).toThrow(/x\.yaml:1:22: a doesn't take extra/);
  });

  it.each([
    [
      "a missing field",
      "a: { }",
      { name: "string" },
      /x\.yaml:1:4: a needs name/,
    ],
    [
      "a wrong type",
      "a: { flag: yes }",
      { flag: "boolean" },
      /x\.yaml:1:12: flag must be true or false/,
    ],
    [
      "null where it isn't allowed",
      "a: { name: ~ }",
      { name: "string" },
      /name must be a string/,
    ],
    ["a scalar", "a: 1", { name: "string" }, /expected a map or a list/],
  ] as const)("expectShape fails on %s", (_, source, shape, message) => {
    const { reader, root } = read(source);

    expect(() => reader.expectShape(at(root, "a"), "a", shape)).toThrow(
      message,
    );
  });
});
