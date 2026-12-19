import type { Runner } from "@a1liu/js-utils/vitest/yaml-tests";

export function add(a: number, b: number): number {
  return a + b;
}

export async function divide(a: number, b: number): Promise<number> {
  if (b === 0) throw new RangeError("division by zero");
  return a / b;
}

export function readEnv(key: string): string | null {
  return process.env[key] ?? null;
}

export function writeEnv(key: string, value: string): void {
  process.env[key] = value;
}

export function append<T>(list: Array<T>, item: T): Array<T> {
  list.push(item);
  return list;
}

export const adding: Runner = () => ({
  run: (a, b) => (a as number) + (b as number),
});
