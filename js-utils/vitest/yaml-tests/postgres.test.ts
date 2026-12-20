import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { connect, query, rows, seed } from "./postgres.js";

const skipped = new Error("skipped");

const contextWith = (skip: () => never) => ({ skip }) as unknown as TestContext;

describe("postgres without DATABASE_URL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("connects to nothing", async () => {
    vi.stubEnv("DATABASE_URL", "");

    await expect(connect()).resolves.toBeNull();
  });

  it.each([
    ["a query", () => query.run, { db: null, sql: "SELECT 1" }],
    ["a rows check", () => rows.run, { db: null, table: "items", rows: [] }],
    ["a seed", () => seed.run, { db: null, tables: {} }],
  ] as const)("skips %s by default", async (_, step, params) => {
    const skip = vi.fn((): never => {
      throw skipped;
    });

    await expect(step()(contextWith(skip), params as never)).rejects.toBe(
      skipped,
    );
    expect(skip).toHaveBeenCalledWith("DATABASE_URL is not set");
  });

  it("fails a query when asked", async () => {
    const skip = vi.fn((): never => {
      throw skipped;
    });

    await expect(
      query.run(contextWith(skip), {
        db: null,
        sql: "SELECT 1",
        whenUnavailable: "fail",
      }),
    ).rejects.toThrow("DATABASE_URL is not set");
    expect(skip).not.toHaveBeenCalled();
  });
});
