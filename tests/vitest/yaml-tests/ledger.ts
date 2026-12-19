import type {
  TestRunner,
  Verifier,
  VerifyContext,
  YamlTestContext,
} from "@a1liu/js-utils/vitest/yaml-tests";

/** Stands in for a harness that writes to a database its verifiers read. */
export class Ledger implements TestRunner {
  constructor(private readonly context: YamlTestContext) {}

  run({ deposits }: { deposits: Array<number> }) {
    const rows: Array<{ amount: number }> = [];
    this.context.state.rows = rows;
    this.context.onCleanup(() => {
      rows.length = 0;
    });

    for (const amount of deposits) {
      if (amount <= 0) throw new Error(`bad deposit: ${amount}`);
      rows.push({ amount });
    }
    return { balance: rows.reduce((sum, row) => sum + row.amount, 0) };
  }
}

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
