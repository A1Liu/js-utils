import {
  isMap,
  isNode,
  isScalar,
  Scalar,
  visit,
  type CollectionTag,
  type Document,
  type Node,
  type ScalarTag,
} from "yaml";
import { z } from "zod";
import type { Location, ModuleRef } from "./compile.js";

const FIXTURE = "!fixture";
const FACTORY = "!factory";

/** Keeps `!fixture name` a plain scalar until `resolveFixtures` replaces it. */
export const fixtureTag: ScalarTag = {
  tag: FIXTURE,
  resolve: (name) => name,
};

/** Keeps `!factory` a tagged map until `resolveFixtures` replaces it. */
export const factoryTag: CollectionTag = {
  tag: FACTORY,
  collection: "map",
  resolve: (map) => map,
};

/**
 * A `!factory` in a fixture. The runtime calls it once per test that uses it,
 * so every copy shares this object and one test sees one instance.
 */
export class FactoryCall {
  constructor(
    readonly ref: ModuleRef,
    readonly args: Array<unknown>,
    readonly location: Location | undefined,
  ) {}
}

const FactorySchema = z
  .object({
    call: z.string().min(1),
    args: z.array(z.unknown()).optional(),
  })
  .strict();

export interface FixtureHooks {
  fail(node: Node, message: string): never;
  ref(text: string): ModuleRef;
  locate(node: Node): Location | undefined;
}

/**
 * Replaces each `!fixture name` outside the top-level `fixtures` map with a
 * copy of that fixture's node, so no two references share a value. Fixtures
 * may reference each other. A copy takes the reference's position, so a
 * failure inside it points at the test that used it.
 */
export function resolveFixtures(
  doc: Document,
  { fail, ref, locate }: FixtureHooks,
): void {
  const root = doc.contents;
  if (!isMap(root)) return;

  const definitions = root.get("fixtures", true);
  const resolved = new Map<string, Node>();
  const resolving: Array<string> = [];

  const lookup = (reference: Node): Node => {
    if (!isScalar(reference) || typeof reference.value !== "string") {
      return fail(reference, `${FIXTURE} takes a fixture name`);
    }
    const name = reference.value;

    const done = resolved.get(name);
    if (done) return copyAt(done, reference);
    if (resolving.includes(name)) {
      return fail(
        reference,
        `fixtures form a cycle: ${[...resolving, name].join(" -> ")}`,
      );
    }

    const definition = isMap(definitions)
      ? definitions.get(name, true)
      : undefined;
    if (!isNode(definition)) return fail(reference, `no fixture named ${name}`);

    resolving.push(name);
    const value = replaceFactories(replaceRefs(definition.clone() as Node));
    resolving.pop();
    resolved.set(name, value);
    return copyAt(value, reference);
  };

  const replaceRefs = (node: Node): Node =>
    replaceTagged(node, FIXTURE, lookup);

  const replaceFactories = (node: Node): Node =>
    replaceTagged(node, FACTORY, (factory) => {
      if (!isMap(factory)) {
        return fail(factory, `${FACTORY} takes a map with call and args`);
      }
      const args = factory.get("args", true);
      if (isNode(args)) factory.set("args", replaceFactories(args));

      const parsed = FactorySchema.safeParse(factory.toJS(doc));
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; ");
        return fail(factory, `${FACTORY} is malformed: ${issues}`);
      }
      const { call, args: values = [] } = parsed.data;
      return new Scalar(new FactoryCall(ref(call), values, locate(factory)));
    });

  for (const pair of root.items) {
    if (isScalar(pair.key) && pair.key.value === "fixtures") continue;
    if (!isNode(pair.value)) continue;

    pair.value = replaceTagged(replaceRefs(pair.value), FACTORY, (factory) =>
      fail(factory, `${FACTORY} only works inside fixtures`),
    );
  }
}

function replaceTagged(
  node: Node,
  tag: string,
  replace: (node: Node) => Node,
): Node {
  if (node.tag === tag) return replace(node);
  visit(node, {
    Node: (_, child) => (child.tag === tag ? replace(child) : undefined),
  });
  return node;
}

function copyAt(node: Node, reference: Node): Node {
  const copy = node.clone() as Node;
  const place = (target: Node) => {
    target.range = reference.range;
  };
  place(copy);
  visit(copy, { Node: (_, child) => place(child) });
  return copy;
}
