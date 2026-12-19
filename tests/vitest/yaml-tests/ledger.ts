import { expect } from "vitest";

export interface Ledger {
  rows: Array<{ amount: number }>;
}

export function openLedger(deposits: Array<number> = []): Ledger {
  const ledger: Ledger = { rows: [] };
  deposit(ledger, deposits);
  return ledger;
}

export function deposit(
  ledger: Ledger,
  amounts: Array<number>,
): { balance: number; count: number } {
  for (const amount of amounts) {
    if (amount <= 0) throw new Error(`bad deposit: ${amount}`);
    ledger.rows.push({ amount });
  }
  const balance = ledger.rows.reduce((sum, row) => sum + row.amount, 0);
  return { balance, count: ledger.rows.length };
}

export function rowsOf(ledger: Ledger): Array<{ amount: number }> {
  return ledger.rows;
}

export default function expectCount(ledger: Ledger, count: number): void {
  expect(ledger.rows).toHaveLength(count);
}
