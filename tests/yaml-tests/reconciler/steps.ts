// Steps over the reconciler, its store and the mock API.

import type { Step } from "@a1liu/js-utils/yaml-tests";
import {
  connect,
  seed,
  type PostgresConnection,
} from "@a1liu/js-utils/yaml-tests/postgres";
import type pg from "pg";
import type { TestContext } from "vitest";
import { type Call, MockApi, type Response } from "./api.js";
import { reconcile as run, SCHEMA } from "./reconciler.js";

type Db = PostgresConnection | null;

/** The reconciler's tables, in a schema of their own, holding `tables`' rows. */
export const store: Step<{
  tables: Record<string, Array<Record<string, unknown>>>;
}> = {
  async run(context, { tables }) {
    const db = await connect({ isolation: "schema", setup: SCHEMA });
    try {
      await seed.run(context, { db, tables });
    } catch (error) {
      // The seed's error says what went wrong; a failed cleanup after it doesn't.
      await db?.[Symbol.asyncDispose]().catch(() => {});
      throw error;
    }
    return db;
  },
};

/** The mock API, answering with `responses` first. */
export function api(responses: Array<Response>): Promise<MockApi> {
  return new MockApi(responses).listen();
}

/** `db`, or a skipped test without `DATABASE_URL`. */
function client(db: Db, { skip }: TestContext): pg.Client {
  return (db ?? skip("DATABASE_URL is not set")).client;
}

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
  const key = (item: T) => JSON.stringify(item, sortedKeys);
  return [...items].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

/** A `JSON.stringify` replacer that writes each object's keys in order. */
function sortedKeys(_: string, value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}
