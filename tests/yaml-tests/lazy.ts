const events: Array<string> = [];

interface Named {
  name: string;
}

export function open(name: string): Named & Disposable {
  events.push(`open ${name}`);
  return { name, [Symbol.dispose]: () => events.push(`close ${name}`) };
}

export function wrap(outer: Named): Named & Disposable {
  return open(`inner of ${outer.name}`);
}

export function nameOf(named: Named): string {
  return named.name;
}

export function take(): Array<string> {
  return events.splice(0);
}
