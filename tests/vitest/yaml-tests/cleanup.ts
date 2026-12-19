import { expect } from "vitest";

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

export function openPlainDb(name: string): Db {
  events.push(`open ${name}`);
  return { name, rows: [] };
}

export function closeDb(db: Db): void {
  events.push(`close ${db.name}`);
}

export function insert(db: Db, row: number): number {
  db.rows.push(row);
  return db.rows.length;
}

export function takeEvents(): Array<string> {
  return events.splice(0);
}

export function expectRows(db: Db, rows: Array<number>): void {
  expect(db.rows).toEqual(rows);
}
