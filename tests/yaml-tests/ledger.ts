import type { Step } from "@a1liu/js-utils/yaml-tests";

interface Ledger {
  rows: Array<{ amount: number }>;
}

export function openLedger(): Ledger {
  return { rows: [] };
}

/** Stands in for a harness that writes to a database its checks read. */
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

export const checks = { count };
