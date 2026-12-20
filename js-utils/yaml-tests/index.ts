export { YamlTestsError } from "./parse.js";
export type * from "./types.js";

/** Fails a test that should have stopped at an earlier step. */
export function unreachable(): never {
  throw new Error("an earlier step should have stopped this test");
}
