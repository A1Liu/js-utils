import type { PostgresConnection } from "@a1liu/js-utils/vitest/yaml-tests/postgres";

let remembered: string | undefined;

/** Remembers the test's own schema, and whether it's one `connect` made. */
export async function rememberSchema(db: PostgresConnection): Promise<boolean> {
  const { rows } = await db.client.query<{ schema: string }>(
    "SELECT current_schema() AS schema",
  );
  remembered = rows[0].schema;
  return remembered.startsWith("yaml_test_");
}

export async function rememberedSchemaExists(
  db: PostgresConnection,
): Promise<boolean> {
  if (!remembered) throw new Error("no schema was remembered");
  const { rows } = await db.client.query(
    "SELECT 1 FROM pg_namespace WHERE nspname = $1",
    [remembered],
  );
  return rows.length > 0;
}
