import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, query, rows } from "./postgres.js";
import { skipNote } from "./skip.js";

describe("postgres without DATABASE_URL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("connects to nothing", async () => {
    vi.stubEnv("DATABASE_URL", "");

    await expect(connect()).resolves.toBeNull();
  });

  it.each([
    ["a query", () => query({ db: null, sql: "SELECT 1" })],
    ["a rows check", () => rows({ db: null, table: "items", rows: [] })],
  ])("skips %s by default", async (_, step) => {
    const error = await step().catch((error: unknown) => error);

    expect(skipNote(error)).toEqual({ note: "DATABASE_URL is not set" });
  });

  it("fails a query when asked", async () => {
    const error = await query({
      db: null,
      sql: "SELECT 1",
      whenUnavailable: "fail",
    }).catch((error: unknown) => error);

    expect(error).toEqual(new Error("DATABASE_URL is not set"));
    expect(skipNote(error)).toBeUndefined();
  });
});
