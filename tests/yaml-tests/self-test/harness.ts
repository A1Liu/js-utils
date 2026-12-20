// Steps the runner's own `*.test.yaml` suites call on YAML files under test,
// with paths relative to the suite. Each returns plain data with no undefined
// fields, so `equal` can check it whole.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { TestContext } from "vitest";
import { z } from "zod";
import {
  parseYamlTests,
  YamlTestsError,
} from "@a1liu/js-utils/yaml-tests/_internal";
import type { Step } from "@a1liu/js-utils/yaml-tests";

const File = z.object({ file: z.string() }).strict();
const Folder = z.object({ folder: z.string() }).strict();

/** What the parser made of `file`, as `plain` data. */
export const parse: Step<z.input<typeof File>> = {
  run: (context, params) => {
    const { file } = File.parse(params);
    return plain(parseYamlTests(readFileSync(at(context, file), "utf8"), file));
  },
};

/**
 * Each file in `folder` by name, with the first line of its parse error,
 * minus the file name it starts with.
 */
export const rejections: Step<z.input<typeof Folder>> = {
  run: (context, params) => {
    const folder = at(context, Folder.parse(params).folder);
    const names = readdirSync(folder).filter((name) => name.endsWith(".yaml"));
    return Object.fromEntries(
      names.sort().map((name) => [name, rejection(folder, name)]),
    );
  },
};

function rejection(folder: string, name: string): string {
  try {
    parseYamlTests(readFileSync(resolve(folder, name), "utf8"), name);
    return "parsed";
  } catch (error) {
    if (!(error instanceof YamlTestsError)) return String(error);
    const [line] = error.message.split("\n");
    if (!line.startsWith(`${name}:`)) return `without the file name: ${line}`;
    return line.slice(name.length + 1).trimStart();
  }
}

/** Its argument, so `expect` can check part of an output reached with `!from`. */
export function value(value: unknown): unknown {
  return value;
}

function at(context: TestContext, path: string): string {
  return resolve(dirname(context.task.file.filepath), path);
}

/** Maps as objects and locations as `line:column`, without undefined fields. */
function plain(value: unknown): unknown {
  if (value instanceof Map) value = Object.fromEntries(value);
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const { line, column, ...rest } = value as Record<string, unknown>;
  if (typeof line === "number" && typeof column === "number") {
    if (Object.keys(rest).length === 0) return `${line}:${column}`;
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, field]) =>
      field === undefined ? [] : [[key, plain(field)]],
    ),
  );
}
