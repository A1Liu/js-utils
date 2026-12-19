import type { Step } from "@a1liu/js-utils/vitest/yaml-tests";

interface Ledger {
  rows: Array<{ amount: number }>;
}

/** Stands in for a database the steps write to and check, emptied after the test. */
export function openLedger(): Ledger & Disposable {
  const rows: Ledger["rows"] = [];
  return { rows, [Symbol.dispose]: () => void rows.splice(0) };
}

export function deposit(
  ledger: Ledger,
  deposits: Array<number>,
): { balance: number } {
  for (const amount of deposits) {
    if (amount <= 0) throw new Error(`bad deposit: ${amount}`);
    ledger.rows.push({ amount });
  }
  return { balance: ledger.rows.reduce((sum, row) => sum + row.amount, 0) };
}

export const ledgerRows: Step<{
  ledger: Ledger;
  rows: Array<{ amount: number }>;
}> = {
  run: ({ expect }, { ledger, rows }) => {
    expect(ledger.rows).toEqual(rows);
  },
};

const count: Step<{ ledger: Ledger; count: number }> = {
  run: ({ expect }, { ledger, count }) => {
    expect(ledger.rows.length).toBe(count);
  },
};
export default count;
