import type {
  Runner,
  YamlTestContext,
} from "@a1liu/js-utils/vitest/yaml-tests";
import type { PostgresConnection } from "@a1liu/js-utils/vitest/yaml-tests/postgres";

let remembered: string | undefined;

/** `db`, or a skipped test without a database, as `postgres#query` does. */
const connection = (
  db: PostgresConnection | null,
  { test }: YamlTestContext,
): PostgresConnection => db ?? test.skip("DATABASE_URL is not set");

export const rememberSchema: Runner<{ db: PostgresConnection | null }> = (
  { db },
  context,
) => {
  connection(db, context);
  // TODO: get search path from Postgres to fix this test
  // remembered = db.schema;
};

export const rememberedSchemaExists: Runner<{
  db: PostgresConnection | null;
}> = async ({ db }, context) => {
  const { rows } = await connection(db, context).client.query(
    "SELECT 1 FROM pg_namespace WHERE nspname = $1",
    [remembered],
  );
  return rows.length > 0;
};
