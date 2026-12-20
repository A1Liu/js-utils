// Usage:
//
//   fixtures:
//     db: !call
//       call: "@a1liu/js-utils/yaml-tests/postgres#connect"
//       args: [{ setup: "CREATE TABLE items (id int, name text)" }]
//   tests:
//     - name: inserts
//       steps:
//         - call: "@a1liu/js-utils/yaml-tests/postgres#seed"
//           params: { db: !from db, tables: { items: [{ id: 1, name: a }] } }
//         - call: "@a1liu/js-utils/yaml-tests/postgres#rows"
//           params: { db: !from db, table: items, rows: [{ id: 1 }] }

import stringify from "fast-json-stable-stringify";
import pg from "pg";
import { z } from "zod";
import type { TestContext } from "vitest";
import type { Step } from "./types.js";

/** A client whose `search_path` starts with a schema of its own. */
export class PostgresConnection implements AsyncDisposable {
  readonly client: pg.Client;
  private connected = false;

  constructor(
    connectionString: string,
    readonly dispose?: (conn: PostgresConnection) => Promise<void>,
  ) {
    this.client = new pg.Client({ connectionString });
  }

  /** Connects, or ends the client and throws why it couldn't. */
  async connect() {
    try {
      await this.client.connect();
      this.connected = true;
    } catch (error) {
      await this.client.end().catch(() => {});
      throw error;
    }
  }

  /** Runs `dispose` and ends the client, once, and only if it connected. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    try {
      await this.dispose?.(this);
    } finally {
      await this.client.end();
    }
  }
}

/**
 * Cleans up after `error` and throws it. A failed cleanup can leave a schema
 * or database behind, so it's warned about, but `error` is what went wrong.
 */
async function failAfter(
  error: unknown,
  cleanup: () => Promise<void>,
): Promise<never> {
  await cleanup().catch((cleanupError: unknown) => {
    console.warn(
      "postgres#connect: cleanup after a failure failed",
      cleanupError,
    );
  });
  throw error;
}

export interface ConnectOptions {
  isolation?: "schema" | "database";
  /** SQL to run in the new schema before the test, e.g. `CREATE TABLE`s. */
  setup?: string;
}

/* A `!call` for a connection in a fresh schema */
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
          await conn.client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        });

        await conn.connect();
        try {
          await conn.client.query(`
          CREATE SCHEMA ${schema};
          SET search_path TO ${schema}, public;
          `);
        } catch (error) {
          return failAfter(error, () => conn[Symbol.asyncDispose]());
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

        const drop = async () => {
          await using baseConn = new PostgresConnection(url, undefined);
          await baseConn.connect();
          await baseConn.client.query(`DROP DATABASE ${database}`);
        };
        const dbConn = new PostgresConnection(urlObject.href, async (conn) => {
          await conn.client.end();
          await drop();
        });

        try {
          await dbConn.connect();
        } catch (error) {
          return failAfter(error, drop);
        }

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
    return failAfter(error, () => conn[Symbol.asyncDispose]());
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
export const query: Step<z.input<typeof QueryParams>> = {
  params: QueryParams,
  async run(context, params) {
    const { db, sql, values, whenUnavailable } = QueryParams.parse(params);
    const { client } = available(db, whenUnavailable, context);
    return rowsOf(await client.query(sql, values));
  },
};

/** `db`, or a skip or failure without `DATABASE_URL`, as `whenUnavailable` says. */
function available(
  db: PostgresConnection | null,
  whenUnavailable: z.output<typeof WhenUnavailable>,
  { skip }: TestContext,
): PostgresConnection {
  if (db) return db;
  if (whenUnavailable === "skip") skip("DATABASE_URL is not set");
  throw new Error("DATABASE_URL is not set");
}

const SeedParams = z
  .object({
    db: Connection.nullable(),
    tables: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
    whenUnavailable: WhenUnavailable,
  })
  .strict();

/**
 * Inserts each table's rows in order. A column a row leaves out takes its
 * default, and a `json` or `jsonb` column's value goes in as JSON.
 */
export const seed: Step<z.input<typeof SeedParams>> = {
  params: SeedParams,
  async run(context, params) {
    const { db, tables, whenUnavailable } = SeedParams.parse(params);
    const { client } = available(db, whenUnavailable, context);
    for (const [table, rows] of Object.entries(tables)) {
      const json = await jsonColumns(client, table);
      for (const row of rows) {
        const columns = Object.keys(row);
        if (columns.length === 0) {
          await client.query(`INSERT INTO ${identifier(table)} DEFAULT VALUES`);
          continue;
        }
        const names = columns.map(pg.escapeIdentifier).join(", ");
        const values = columns.map((_, index) => `$${index + 1}`).join(", ");
        await client.query(
          `INSERT INTO ${identifier(table)} (${names}) VALUES (${values})`,
          columns.map((column) =>
            json.has(column) && row[column] !== null
              ? JSON.stringify(row[column])
              : row[column],
          ),
        );
      }
    }
  },
};

/** `table`'s `json` and `jsonb` columns, which pg would send a list to as an array. */
async function jsonColumns(
  client: pg.Client,
  table: string,
): Promise<Set<string>> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT attname AS name FROM pg_attribute
    WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped
      AND atttypid IN ('json'::regtype, 'jsonb'::regtype)`,
    [identifier(table)],
  );
  return new Set(rows.map(({ name }) => name));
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
export const rows: Step<z.input<typeof RowsExpected>> = {
  params: RowsExpected,
  async run(context, params) {
    const parsed = RowsExpected.parse(params);
    const { table, values, ordered } = parsed;
    const db = available(parsed.db, parsed.whenUnavailable, context);
    const sql = parsed.sql ?? `SELECT * FROM ${identifier(table!)}`;

    const columns = [...new Set(parsed.rows.flatMap(Object.keys))];
    const actual = rowsOf(await db.client.query(sql, values)).map((row) =>
      Object.fromEntries(
        columns.map((column) => [column, normalize(row[column])]),
      ),
    );
    const wanted = parsed.rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => [
          column,
          normalize(value),
        ]),
      ),
    );

    if (ordered) context.expect(actual).toEqual(wanted);
    else context.expect(sorted(actual)).toEqual(sorted(wanted));
  },
};

/** `schema.table` or `table`, quoted. */
function identifier(table: string): string {
  return table.split(".").map(pg.escapeIdentifier).join(".");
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
