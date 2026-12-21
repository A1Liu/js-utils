export function add(a: number, b: number): number {
  return a + b;
}

export async function divide(a: number, b: number): Promise<number> {
  if (b === 0) throw new RangeError("division by zero");
  return a / b;
}

export function divmod(
  a: number,
  b: number,
): { quotient: number; remainder: number } {
  return { quotient: Math.floor(a / b), remainder: a % b };
}

export function identity<T>(value: T): T {
  return value;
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

export const counter = {
  count: 0,
  bump(): number {
    return ++this.count;
  },
};
