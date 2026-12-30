import { difference } from "es-toolkit";
import { isMap, isScalar, isSeq, type Node } from "yaml";
import { z } from "zod";
import {
  FROM,
  LOCATION,
  type Location,
  type Read,
  type TreeReader,
} from "./tree.js";

/** `path#export.property...`; the export defaults to `default`. */
export interface ModuleRef {
  module: string;
  export: string;
  /** Properties read off the export, in order. */
  properties: Array<string>;
}

export interface ExprValue {
  kind: "value";
  value: unknown;
  location: Location;
}

export interface ExprMap {
  kind: "map";
  entries: Map<string, Expr>;
  location: Location;
}

export interface ExprArray {
  kind: "array";
  items: Array<Expr>;
  location: Location;
}

export class Scope {
  /** Each name `!from` refers to, and where it first does. */
  readonly usedNames: Map<string, Location> = new Map();
  readonly fixtureNames: Set<string> = new Set();

  constructor(
    readonly allowedNames: Set<string>,
    readonly parentScope?: Scope | undefined,
  ) {}

  child() {
    return new Scope(new Set(this.allowedNames), this);
  }
}

/**
 * What a step calls, and with what: `args: x` is `params: { args: x }`. The
 * runtime merges each into the defaults. A step with `value` returns it, and
 * takes no call, params or defaults.
 */
export interface ParsedInput {
  call?: ModuleRef;
  params?: Expr;
  value?: Expr;
  /** The fixtures and steps it refers to itself. */
  uses: Array<string>;
  location: Location;
}

/** `!from id.key`: a fixture or an earlier step's output, then `path` into it. */
export interface ExprFrom {
  kind: "from";
  id: string;
  path: Array<string>;
  location: Location;
}

export type Expr = ExprValue | ExprMap | ExprArray | ExprFrom;

/** What parsing shares: the document's reader and where module refs go. */
export interface ParseContext {
  reader: TreeReader;
  ref(text: string): ModuleRef;
}

/** A step id or fixture name. */
export const ID = /^[A-Za-z_][\w-]*$/;

export const Input = z.object({
  call: z.string().min(1).optional(),
  args: z.unknown().optional(),
  params: z.unknown().optional(),
});

/** A step's input, or `value` in place of a call. */
export const StepInput = Input.extend({ value: z.unknown().optional() });

const Fixture = StepInput.strict();

/** Fixture `name`'s step, which needs a call or a value. */
export function parseFixture(
  ctx: ParseContext,
  name: string,
  definition: Node,
  scope: Scope,
): ParsedInput {
  const what = `fixture ${name}`;
  const { node, location } = ctx.reader.resolve(definition);
  if (!isMap(node)) {
    ctx.reader.fail(location, `expected step, got something else instead`);
  }
  const fields = ctx.reader.expectShape(definition, what, Fixture);
  const input = parseInput(ctx, fields, scope, what);
  if (!input.call && !input.value) {
    ctx.reader.fail(input.location, `${what} needs call or value`);
  }
  checkNames(ctx, scope);
  return input;
}

/** Fails at the first name used in `scope` that isn't allowed there. */
export function checkNames(
  { reader }: ParseContext,
  { usedNames, allowedNames }: Scope,
): void {
  const [unknown] = difference([...usedNames.keys()], [...allowedNames]);
  if (unknown !== undefined) {
    reader.fail(
      usedNames.get(unknown)!,
      `no earlier step or fixture has id ${unknown}`,
    );
  }
}

/** An expression located where `node` is, even when it's an alias. */
export function parseExpr(ctx: ParseContext, node: Node, scope: Scope): Expr {
  const { reader } = ctx;
  const { node: target, location } = reader.unalias(node);

  if (target.tag === FROM) return parseFrom(ctx, target, location, scope);
  if (isMap(target)) {
    const entries = new Map<string, Expr>();
    for (const [key, value] of reader.entriesOf(target)) {
      entries.set(key, parseExpr(ctx, value, scope));
    }
    return { kind: "map", entries, location };
  }
  if (isSeq(target)) {
    const items = target.items.map((item) =>
      parseExpr(ctx, reader.child(item, target), scope),
    );
    return { kind: "array", items, location };
  }
  const value = isScalar(target) ? target.value : null;
  return { kind: "value", value, location };
}

/** A step's call and params, or its value, from what `STEP_INPUT` reads. */
export function parseInput(
  ctx: ParseContext,
  fields: Read<typeof StepInput>,
  scope: Scope,
  what: string,
): ParsedInput {
  const location = fields[LOCATION];
  if (fields.args && fields.params) {
    ctx.reader.fail(location, `${what} sets both args and params`);
  }
  if (fields.value) {
    const other = (["call", "args", "params"] as const).find(
      (key) => fields[key] !== undefined,
    );
    if (other)
      ctx.reader.fail(location, `${what} sets both value and ${other}`);
  }
  const value = fields.value && parseExpr(ctx, fields.value, scope);
  const params = parseParams(ctx, fields, scope);

  return {
    call: fields.call === undefined ? undefined : ctx.ref(fields.call),
    params,
    ...(value && { value }),
    uses: [...scope.usedNames.keys()],
    location,
  };
}

function parseParams(
  ctx: ParseContext,
  fields: Read<typeof Input>,
  scope: Scope,
): Expr | undefined {
  if (!fields.args) {
    return fields.params && parseExpr(ctx, fields.params, scope);
  }
  const args = parseExpr(ctx, fields.args, scope);
  const entries = new Map([["args", args]]);
  return { kind: "map", entries, location: args.location };
}

function parseFrom(
  ctx: ParseContext,
  node: Node,
  location: Location,
  scope: Scope,
): ExprFrom {
  const { reader } = ctx;
  if (!isScalar(node) || typeof node.value !== "string" || !node.value) {
    return reader.fail(location, `${FROM} takes a step id or fixture name`);
  }

  const [id, ...path] = node.value.split(".");
  if (!scope.usedNames.has(id)) scope.usedNames.set(id, location);
  return { kind: "from", id, path, location };
}
