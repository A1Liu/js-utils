import { expect } from "vitest";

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

export function ledgerRows(
  ledger: Ledger,
  expected: Array<{ amount: number }>,
): void {
  expect(ledger.rows).toEqual(expected);
}

export default function count(ledger: Ledger, expected: number): void {
  expect(ledger.rows.length).toBe(expected);
}
