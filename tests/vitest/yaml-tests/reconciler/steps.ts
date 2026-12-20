// Steps over the reconciler, its store and the mock API.

import type { Step } from "@a1liu/js-utils/vitest/yaml-tests";
import {
  connect,
  type PostgresConnection,
} from "@a1liu/js-utils/vitest/yaml-tests/postgres";
import pg from "pg";
import type { TestContext } from "vitest";
import { type Call, MockApi, type Response } from "./api.js";
import { reconcile as run, SCHEMA } from "./reconciler.js";

type Db = PostgresConnection | null;

/** A `!factory`: the reconciler's tables in a schema of their own. */
export function store(): Promise<Db> {
  return connect({ isolation: "schema", setup: SCHEMA });
}

/** `db`, or a skipped test without `DATABASE_URL`. */
function client(db: Db, { skip }: TestContext): pg.Client {
  return (db ?? skip("DATABASE_URL is not set")).client;
}

export const seed: Step<{
  db: Db;
  tables: Record<string, Array<Record<string, unknown>>>;
}> = {
  async run(context, { db, tables }) {
    const conn = client(db, context);
    for (const [table, rows] of Object.entries(tables)) {
      for (const row of rows) {
        const columns = Object.keys(row).map(pg.escapeIdentifier);
        const values = columns.map((_, index) => `$${index + 1}`);
        await conn.query(
          `INSERT INTO ${pg.escapeIdentifier(table)} (${columns})
          VALUES (${values})`,
          Object.values(row),
        );
      }
    }
  },
};

export const api: Step<{ responses?: Array<Response> }> = {
  run: (_, { responses = [] }) => new MockApi(responses).listen(),
};

export const reconcile: Step<{
  db: Db;
  api: MockApi;
  checkpoint: string;
  limit?: number;
  rootChapterId?: number;
}> = {
  run(context, { db, api, checkpoint, limit = 25, rootChapterId = 1 }) {
    return run(
      { db: client(db, context), baseUrl: api.url, rootChapterId },
      { checkpoint: new Date(checkpoint), limit },
    );
  },
};

export const calls: Step<{
  api: MockApi;
  calls: Array<Call>;
  unordered?: boolean;
}> = {
  run({ expect }, { api, calls, unordered }) {
    if (unordered) expect(sorted(api.calls)).toEqual(sorted(calls));
    else expect(api.calls).toEqual(calls);
  },
};

function sorted<T>(items: Array<T>): Array<T> {
  const key = (item: T) => JSON.stringify(item);
  return [...items].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}
