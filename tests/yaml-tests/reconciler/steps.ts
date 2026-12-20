// Steps over the reconciler, its store and the mock API.

import type { Step } from "@a1liu/js-utils/yaml-tests";
import {
  connect,
  PostgresConnection,
  seed,
} from "@a1liu/js-utils/yaml-tests/postgres";
import type { TestContext } from "vitest";
import { z } from "zod";
import { type Call, MockApi, type Response } from "./api.js";
import { reconcile as run, SCHEMA } from "./reconciler.js";

const StoreParams = z
  .object({ tables: z.record(z.array(z.record(z.unknown()))) })
  .strict();

/** The reconciler's tables, in a schema of their own, holding `tables`' rows. */
export const store: Step<z.output<typeof StoreParams>> = {
  params: StoreParams,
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

const ReconcileParams = z
  .object({
    db: z.instanceof(PostgresConnection).nullable(),
    api: z.instanceof(MockApi),
    checkpoint: z.string().datetime({ offset: true }),
    limit: z.number().int().positive().default(25),
    rootChapterId: z.number().int().default(1),
  })
  .strict();

export const reconcile: Step<z.output<typeof ReconcileParams>> = {
  params: ReconcileParams,
  run(context, { db, api, checkpoint, limit, rootChapterId }) {
    return run(
      { db: client(db, context), baseUrl: api.url, rootChapterId },
      { checkpoint: new Date(checkpoint), limit },
    );
  },
};

/** `db`'s client, or a skipped test without `DATABASE_URL`. */
function client(db: PostgresConnection | null, { skip }: TestContext) {
  return (db ?? skip("DATABASE_URL is not set")).client;
}

/** The calls `api` got, once every response it was given has been used. */
export function calls(api: MockApi): Array<Call> {
  const unused = api.unused();
  if (unused.length > 0) {
    throw new Error(`unused responses: ${JSON.stringify(unused)}`);
  }
  return api.calls;
}
