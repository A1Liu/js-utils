import type {
  Runner,
  Verifier,
  VerifyContext,
} from "../../../js-utils/vitest/yaml-tests";

interface Params {
  deposits: Array<number>;
}

/** Stands in for a harness that writes to a database its verifiers read. */
export const runLedger: Runner<Params> = async ({ deposits }, context) => {
  const rows: Array<{ amount: number }> = [];
  context.state.rows = rows;
  context.onCleanup(() => {
    rows.length = 0;
  });

  for (const amount of deposits) {
    if (amount <= 0) throw new Error(`bad deposit: ${amount}`);
    rows.push({ amount });
  }
  return { balance: rows.reduce((sum, row) => sum + row.amount, 0) };
};

export const ledgerRows: Verifier<Array<{ amount: number }>> = (
  expected,
  { state, test },
) => {
  test.expect(state.rows).toEqual(expected);
};

export default function count(
  expected: number,
  { state, test }: VerifyContext,
): void {
  test.expect((state.rows as Array<unknown>).length).toBe(expected);
}
