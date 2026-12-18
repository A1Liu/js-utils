import { describe, expect, it } from "vitest";
import { LineCounter, parseDocument, type Node } from "yaml";
import {
  factoryTag,
  fixtureTag,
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
    customTags: [fixtureTag, factoryTag],
  });
  const reader = new TreeReader("x.yaml", doc, lineCounter);
  const root = reader.expectMap(doc.contents as Node, "root");
  const fixtures = root.entries.get("fixtures");
  if (fixtures)
    reader.fixtures = reader.expectMap(fixtures, "fixtures").entries;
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

  it("follows aliases and fixtures, located at the reference", () => {
    const { reader, root } = read(
      "fixtures:\n  f: { x: 1 }\nbase: &base { y: 2 }\nviaFixture: !fixture f\nviaAlias: *base\n",
    );

    const fixture = reader.expectMap(at(root, "viaFixture"), "it");
    const alias = reader.expectMap(at(root, "viaAlias"), "it");

    expect([...fixture.entries.keys()]).toEqual(["x"]);
    expect(fixture.location).toEqual({ line: 4, column: 22 });
    expect([...alias.entries.keys()]).toEqual(["y"]);
    expect(alias.location).toEqual({ line: 5, column: 11 });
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
    ["a factory", "a: !factory { call: f }", /expected a map or a list/],
    [
      "a self-reference",
      "fixtures:\n  f: !fixture f\na: !fixture f",
      /refers to itself/,
    ],
    [
      "an unknown fixture",
      "a: !fixture nope",
      /x\.yaml:1:13: no fixture named nope/,
    ],
  ])("fails to decompose %s", (_, source, message) => {
    const { reader, root } = read(source);

    expect(() => reader.decompose(at(root, "a"))).toThrow(YamlTestsError);
    expect(() => reader.decompose(at(root, "a"))).toThrow(message);
  });

  it("names the unknown key and where it is", () => {
    const { reader, root } = read("a: 1\nb: 2\n");

    expect(() => reader.expectKeys(root, ["a"], "root")).toThrow(
      "x.yaml:2:4: root has an unknown key b",
    );
  });
});
