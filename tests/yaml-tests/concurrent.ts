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
