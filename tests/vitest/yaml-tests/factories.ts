import type { Verifier } from "@a1liu/js-utils/vitest/yaml-tests";

const events: Array<string> = [];

interface Db {
  name: string;
  rows: Array<number>;
}

export function openDb(name: string): Db & Disposable {
  events.push(`open ${name}`);
  return {
    name,
    rows: [],
    [Symbol.dispose]: () => events.push(`close ${name}`),
  };
}

export async function openAsyncDb(name: string): Promise<Db & AsyncDisposable> {
  events.push(`open ${name}`);
  return {
    name,
    rows: [],
    [Symbol.asyncDispose]: async () => {
      events.push(`close ${name}`);
    },
  };
}

export function notDisposable(): object {
  return {};
}

export function insert(db: Db, row: number): number {
  db.rows.push(row);
  return db.rows.length;
}

export function takeEvents(): Array<string> {
  return events.splice(0);
}

export const rowsOf: Verifier<{ db: Db; rows: Array<number> }> = (
  { db, rows },
  { test },
) => {
  test.expect(db.rows).toEqual(rows);
};
