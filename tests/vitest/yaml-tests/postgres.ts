import type { PostgresConnection } from "@a1liu/js-utils/vitest/yaml-tests/postgres";
import pg from "pg";

let remembered: string | undefined;

export function rememberSchema(_db: PostgresConnection): void {
  // TODO: get search path from Postgres to fix this test
  // remembered = db.schema;
}

export async function rememberedSchemaExists(): Promise<boolean> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      "SELECT 1 FROM pg_namespace WHERE nspname = $1",
      [remembered],
    );
    return rows.length > 0;
  } finally {
    await client.end();
  }
}
