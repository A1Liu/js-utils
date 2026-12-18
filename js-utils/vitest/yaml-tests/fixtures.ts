import {
  isMap,
  isNode,
  isScalar,
  visit,
  type Document,
  type Node,
  type ScalarTag,
} from "yaml";

const TAG = "!fixture";

/** Keeps `!fixture name` a plain scalar until `resolveFixtures` replaces it. */
export const fixtureTag: ScalarTag = {
  tag: TAG,
  resolve: (name) => name,
};

/**
 * Replaces each `!fixture name` outside the top-level `fixtures` map with a
 * copy of that fixture's node, so no two references share a value. Fixtures
 * may reference each other. A copy takes the reference's position, so a
 * failure inside it points at the test that used it.
 */
export function resolveFixtures(
  doc: Document,
  fail: (node: Node, message: string) => never,
): void {
  const root = doc.contents;
  if (!isMap(root)) return;

  const definitions = root.get("fixtures", true);
  const resolved = new Map<string, Node>();
  const resolving: Array<string> = [];

  const lookup = (ref: Node): Node => {
    if (!isScalar(ref) || typeof ref.value !== "string") {
      return fail(ref, `${TAG} takes a fixture name`);
    }
    const name = ref.value;

    const done = resolved.get(name);
    if (done) return copyAt(done, ref);
    if (resolving.includes(name)) {
      return fail(
        ref,
        `fixtures form a cycle: ${[...resolving, name].join(" -> ")}`,
      );
    }

    const definition = isMap(definitions)
      ? definitions.get(name, true)
      : undefined;
    if (!isNode(definition)) return fail(ref, `no fixture named ${name}`);

    resolving.push(name);
    const value = replaceRefs(definition.clone() as Node);
    resolving.pop();
    resolved.set(name, value);
    return copyAt(value, ref);
  };

  const replaceRefs = (node: Node): Node => {
    if (node.tag === TAG) return lookup(node);
    visit(node, {
      Node: (_, child) => (child.tag === TAG ? lookup(child) : undefined),
    });
    return node;
  };

  for (const pair of root.items) {
    if (isScalar(pair.key) && pair.key.value === "fixtures") continue;
    if (isNode(pair.value)) pair.value = replaceRefs(pair.value);
  }
}

function copyAt(node: Node, ref: Node): Node {
  const copy = node.clone() as Node;
  const place = (target: Node) => {
    target.range = ref.range;
  };
  place(copy);
  visit(copy, { Node: (_, child) => place(child) });
  return copy;
}
