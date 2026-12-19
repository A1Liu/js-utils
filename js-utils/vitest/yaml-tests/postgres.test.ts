import { afterEach, describe, expect, it, vi } from "vitest";
import { connect } from "./postgres.js";
import { skipNote } from "./skip.js";

describe("postgres#connect without DATABASE_URL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("skips the test by default", async () => {
    vi.stubEnv("DATABASE_URL", "");

    const error = await connect().catch((error: unknown) => error);

    expect(skipNote(error)).toEqual({ note: "DATABASE_URL is not set" });
  });

  it("fails when asked", async () => {
    vi.stubEnv("DATABASE_URL", "");

    const error = await connect({ whenUnavailable: "fail" }).catch(
      (error: unknown) => error,
    );

    expect(error).toEqual(new Error("DATABASE_URL is not set"));
    expect(skipNote(error)).toBeUndefined();
  });
});
