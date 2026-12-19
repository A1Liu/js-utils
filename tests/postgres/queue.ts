// Steps for queue.test.yaml: a `PgQueue` over the test's own schema, on a
// plain `pg.Client`.

import { createMigration, PgQueue } from "@a1liu/js-utils/postgres/queue";
import type { Step } from "@a1liu/js-utils/vitest/yaml-tests";
import * as postgres from "@a1liu/js-utils/vitest/yaml-tests/postgres";
import * as z from "zod";

const Payload = z.object({ step: z.string() });
const METHODS = ["addItem", "getItem", "claimNext", "updateItem"] as const;
type Method = (typeof METHODS)[number];

/** A fresh schema holding an `items` queue. */
export const connect = () =>
  postgres.connect({ isolation: "schema", setup: createMigration("items") });

/** Calls the one queue method named in the params, spreading its value. */
export const queue: Step<
  { db: postgres.PostgresConnection | null } & Partial<
    Record<Method, Array<unknown>>
  >
> = {
  run(context, { db, ...calls }) {
    const [method, ...extra] = Object.keys(calls) as Array<Method>;
    if (!METHODS.includes(method) || extra.length > 0) {
      throw new TypeError(`name one of ${METHODS.join(", ")}`);
    }
    if (!db) return context.skip("DATABASE_URL is not set");
    const target = new PgQueue({
      client: db.client,
      table: "items",
      dataSchema: Payload,
    });
    return Reflect.apply(target[method], target, calls[method]!);
  },
};

/** Outputs `value`, for an `expect` on part of an earlier output. */
export const value: Step<{ value: unknown }> = { run: (_, { value }) => value };
