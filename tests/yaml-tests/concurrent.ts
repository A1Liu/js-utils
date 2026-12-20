const waiting: Array<() => void> = [];

/** Resolves once `parties` callers are waiting, or fails if they never are. */
export function meet(parties: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("the other tests never ran")),
      2000,
    );
    waiting.push(() => {
      clearTimeout(timer);
      resolve();
    });
    if (waiting.length === parties) waiting.splice(0).forEach((go) => go());
  });
}

let running = 0;

/** Stays busy for a while, failing if more than `max` callers are at once. */
export async function busy(max: number): Promise<void> {
  running += 1;
  try {
    if (running > max) throw new Error(`${running} ran at once`);
    await new Promise((done) => setTimeout(done, 200));
  } finally {
    running -= 1;
  }
}
