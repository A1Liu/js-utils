import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, query } from "./postgres.js";
import type { YamlTestContext } from "./types.js";

const skipped = new Error("skipped");

const contextWith = (skip: () => never) =>
  ({ test: { skip } }) as unknown as YamlTestContext;

describe("postgres without DATABASE_URL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("connects to nothing", async () => {
    vi.stubEnv("DATABASE_URL", "");

    await expect(connect()).resolves.toBeNull();
  });

  it("skips a query by default", async () => {
    const skip = vi.fn((): never => {
      throw skipped;
    });

    await expect(
      query({ db: null, sql: "SELECT 1" }, contextWith(skip)),
    ).rejects.toBe(skipped);
    expect(skip).toHaveBeenCalledWith("DATABASE_URL is not set");
  });

  it("fails a query when asked", async () => {
    const skip = vi.fn((): never => {
      throw skipped;
    });

    await expect(
      query(
        { db: null, sql: "SELECT 1", whenUnavailable: "fail" },
        contextWith(skip),
      ),
    ).rejects.toThrow("DATABASE_URL is not set");
    expect(skip).not.toHaveBeenCalled();
  });
});
