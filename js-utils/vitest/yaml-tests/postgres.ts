// Postgres helpers for YAML tests. Connections use DATABASE_URL.
//
//   fixtures:
//     db: !factory
//       call: "@a1liu/js-utils/vitest/yaml-tests/postgres#connect"
//       args: [{ setup: "CREATE TABLE items (id int, name text)" }]
//   runner: "@a1liu/js-utils/vitest/yaml-tests/postgres#query"
//   tests:
//     - name: inserts
//       params: { db: !fixture db, sql: "INSERT INTO items VALUES (1, 'a')" }
//       verify:
//         - verifier: "@a1liu/js-utils/vitest/yaml-tests/postgres#rows"
//           expected: { db: !fixture db, table: items, rows: [{ id: 1 }] }

import stringify from "fast-json-stable-stringify";
import pg from "pg";
import { z } from "zod";
import type { Runner, Verifier } from "./types.js";

/** A client whose `search_path` starts with a schema of its own. */
export class PostgresConnection implements AsyncDisposable {
  constructor(
    readonly client: pg.Client,
    readonly schema: string,
  ) {}

  async [Symbol.asyncDispose](): Promise<void> {
    try {
      await this.client.query(
        `DROP SCHEMA ${pg.escapeIdentifier(this.schema)} CASCADE`,
      );
    } finally {
      await this.client.end();
    }
  }
}

export interface ConnectOptions {
  /** SQL to run in the new schema before the test, e.g. `CREATE TABLE`s. */
  setup?: string;
}

/** A `!factory` for a connection in a fresh schema, dropped on dispose. */
export async function connect(
  options: ConnectOptions = {},
): Promise<PostgresConnection> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");

  const client = new pg.Client({ connectionString: url });
  await client.connect();

  const schema = `yaml_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const connection = new PostgresConnection(client, schema);
  try {
    await client.query(`CREATE SCHEMA ${pg.escapeIdentifier(schema)}`);
    await client.query(
      `SET search_path TO ${pg.escapeIdentifier(schema)}, public`,
    );
    if (options.setup) await client.query(options.setup);
  } catch (error) {
    await connection[Symbol.asyncDispose]();
    throw error;
  }
  return connection;
}

const Connection = z.instanceof(PostgresConnection, {
  message: "expected a connection from postgres#connect",
});

const QueryParams = z
  .object({
    db: Connection,
    sql: z.string(),
    values: z.array(z.unknown()).optional(),
  })
  .strict();

/** Runs `sql` and returns its rows, or the last statement's for several. */
export const query: Runner = async (params) => {
  const { db, sql, values } = QueryParams.parse(params);
  return rowsOf(await db.client.query(sql, values));
};

const RowsExpected = z
  .object({
    db: Connection,
    table: z.string().optional(),
    sql: z.string().optional(),
    values: z.array(z.unknown()).optional(),
    rows: z.array(z.record(z.string(), z.unknown())),
    ordered: z.boolean().default(false),
  })
  .strict()
  .refine(
    ({ table, sql }) => (table === undefined) !== (sql === undefined),
    "set exactly one of table or sql",
  );

/**
 * Checks the rows of `table` or `sql` against `rows`, on the columns those
 * rows name. Order is ignored unless `ordered` is set.
 */
export const rows: Verifier = async (expected, { test }) => {
  const parsed = RowsExpected.parse(expected);
  const { db, table, values, ordered } = parsed;
  const sql =
    parsed.sql ??
    `SELECT * FROM ${table!.split(".").map(pg.escapeIdentifier).join(".")}`;

  const columns = [...new Set(parsed.rows.flatMap(Object.keys))];
  const actual = rowsOf(await db.client.query(sql, values)).map((row) =>
    Object.fromEntries(
      columns.map((column) => [column, normalize(row[column])]),
    ),
  );
  const wanted = parsed.rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([column, value]) => [column, normalize(value)]),
    ),
  );

  if (ordered) test.expect(actual).toEqual(wanted);
  else test.expect(sorted(actual)).toEqual(sorted(wanted));
};

function rowsOf(
  result: pg.QueryResult | Array<pg.QueryResult>,
): Array<Record<string, unknown>> {
  return Array.isArray(result) ? (result.at(-1)?.rows ?? []) : result.rows;
}

function normalize(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

function sorted<T>(items: Array<T>): Array<T> {
  return items
    .map((item) => ({ item, key: stringify(item) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ item }) => item);
}
