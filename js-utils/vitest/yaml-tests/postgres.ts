// Usage:
//
//   fixtures:
//     db: !factory
//       call: "@a1liu/js-utils/vitest/yaml-tests/postgres#connect"
//       args: [{ setup: "CREATE TABLE items (id int, name text)" }]
//   tests:
//     - name: inserts
//       steps:
//         - call: "@a1liu/js-utils/vitest/yaml-tests/postgres#query"
//           args: [{ db: !fixture db, sql: "INSERT INTO items VALUES (1, 'a')" }]
//         - call: "@a1liu/js-utils/vitest/yaml-tests/postgres#rows"
//           args: [{ db: !fixture db, table: items, rows: [{ id: 1 }] }]

import stringify from "fast-json-stable-stringify";
import pg from "pg";
import { z } from "zod";
import { expect } from "vitest";
import { skip } from "./skip.js";

/** A client whose `search_path` starts with a schema of its own. */
export class PostgresConnection implements AsyncDisposable {
  readonly client: pg.Client;

  constructor(
    connectionString: string,
    readonly dispose?: (conn: PostgresConnection) => Promise<void>,
  ) {
    this.client = new pg.Client({ connectionString });
  }

  async connect() {
    try {
      await this.client.connect();
    } catch (error) {
      await this[Symbol.asyncDispose]();
      throw error;
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    try {
      await this.dispose?.(this);
    } finally {
      await this.client.end();
    }
  }
}

export interface ConnectOptions {
  isolation?: "schema" | "database";
  /** SQL to run in the new schema before the test, e.g. `CREATE TABLE`s. */
  setup?: string;
}

/* A `!factory` for a connection in a fresh schema */
export async function connect(
  options: ConnectOptions = {},
): Promise<PostgresConnection | null> {
  const url = process.env.DATABASE_URL;
  if (!url) return null;

  const conn = await (async (): Promise<PostgresConnection> => {
    const id = `yaml_test_${crypto.randomUUID().replaceAll("-", "")}`;

    switch (options.isolation) {
      case "schema": {
        const schema = pg.escapeIdentifier(id);
        const conn = new PostgresConnection(url, async (conn) => {
          await conn.client.query(`DROP SCHEMA ${schema} CASCADE`);
        });

        try {
          await conn.connect();
          await conn.client.query(`
          CREATE SCHEMA ${schema};
          SET search_path TO ${schema}, public;
          `);
        } catch (error) {
          await conn[Symbol.asyncDispose]();
          throw error;
        }

        return conn;
      }

      case "database": {
        const database = pg.escapeIdentifier(id);
        {
          await using baseConn = new PostgresConnection(url, undefined);
          await baseConn.connect();
          await baseConn.client.query(`CREATE DATABASE ${database};`);
        }

        const urlObject = new URL(url);
        urlObject.pathname = `/${id}`;

        const dbConn = new PostgresConnection(urlObject.href, async (conn) => {
          await conn.client.end();
          await using baseConn = new PostgresConnection(url, undefined);
          await baseConn.connect();
          await baseConn.client.query(`DROP DATABASE ${database}`);
        });

        await dbConn.connect();

        return dbConn;
      }

      default: {
        const conn = new PostgresConnection(url, undefined);
        await conn.connect();
        return conn;
      }
    }
  })();

  try {
    if (options.setup) await conn.client.query(options.setup);
  } catch (error) {
    await conn[Symbol.asyncDispose]();
    throw error;
  }
  return conn;
}

const Connection = z.instanceof(PostgresConnection, {
  message: "expected a connection from postgres#connect",
});

const WhenUnavailable = z.enum(["skip", "fail"]).default("skip");

const QueryParams = z
  .object({
    db: Connection.nullable(),
    sql: z.string(),
    values: z.array(z.unknown()).optional(),
    whenUnavailable: WhenUnavailable,
  })
  .strict();

/** Runs `sql` and returns its rows, or the last statement's for several. */
export async function query(
  params: z.input<typeof QueryParams>,
): Promise<Array<Record<string, unknown>>> {
  const { db, sql, values, whenUnavailable } = QueryParams.parse(params);
  const { client } = available(db, whenUnavailable);
  return rowsOf(await client.query(sql, values));
}

/** `db`, or a skip or failure without `DATABASE_URL`, as `whenUnavailable` says. */
function available(
  db: PostgresConnection | null,
  whenUnavailable: z.output<typeof WhenUnavailable>,
): PostgresConnection {
  if (db) return db;
  if (whenUnavailable === "skip") skip("DATABASE_URL is not set");
  throw new Error("DATABASE_URL is not set");
}

const RowsExpected = z
  .object({
    db: Connection.nullable(),
    table: z.string().optional(),
    sql: z.string().optional(),
    values: z.array(z.unknown()).optional(),
    rows: z.array(z.record(z.string(), z.unknown())),
    ordered: z.boolean().default(false),
    whenUnavailable: WhenUnavailable,
  })
  .strict()
  .refine(
    ({ table, sql }) => (table === undefined) !== (sql === undefined),
    "set exactly one of table or sql",
  );

/**
 * Checks the rows of `table` or `sql` against `rows`
 */
export async function rows(
  expected: z.input<typeof RowsExpected>,
): Promise<void> {
  const parsed = RowsExpected.parse(expected);
  const { table, values, ordered } = parsed;
  const db = available(parsed.db, parsed.whenUnavailable);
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

  if (ordered) expect(actual).toEqual(wanted);
  else expect(sorted(actual)).toEqual(sorted(wanted));
}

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
