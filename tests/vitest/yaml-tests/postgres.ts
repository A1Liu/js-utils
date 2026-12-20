import type { Step } from "@a1liu/js-utils/vitest/yaml-tests";
import type { PostgresConnection } from "@a1liu/js-utils/vitest/yaml-tests/postgres";
import type { TestContext } from "vitest";

let remembered: string | undefined;

/** `db`, or a skipped test without a database, as `postgres#query` does. */
const connection = (
  db: PostgresConnection | null,
  { skip }: TestContext,
): PostgresConnection => db ?? skip("DATABASE_URL is not set");

/** Remembers the test's own schema, and whether it's one `connect` made. */
export const rememberSchema: Step<{ db: PostgresConnection | null }> = {
  async run(context, { db }) {
    const { rows } = await connection(db, context).client.query<{
      schema: string;
    }>("SELECT current_schema() AS schema");
    remembered = rows[0].schema;
    return remembered.startsWith("yaml_test_");
  },
};

export const rememberedSchemaExists: Step<{
  db: PostgresConnection | null;
}> = {
  async run(context, { db }) {
    const { client } = connection(db, context);
    if (!remembered) throw new Error("no schema was remembered");
    const { rows } = await client.query(
      "SELECT 1 FROM pg_namespace WHERE nspname = $1",
      [remembered],
    );
    return rows.length > 0;
  },
};

/** Fails a test that should have stopped at an earlier step. */
export function unreachable(): never {
  throw new Error("an earlier step should have stopped this test");
}
