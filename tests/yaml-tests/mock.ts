// Steps that record each call, its result, and when the runner disposed that
// result, so the runner's own suites can check what it did with them.

const tracked = new WeakSet<object>();
let disposalOrd = 1;

function step<Params extends Array<any>, Ret>(
  fn: (...params: [...Params]) => Ret,
): (...params: Params) => Promise<Awaited<Ret>> {
  type Call = {
    params: Params;
    ret: Promise<Awaited<Ret>>;
    disposalOrdinal?: number;
    disposalComplete?: true;
  };
  const ctx = {
    stats: {
      calls: 0,
      successes: 0,
      errors: 0,
      disposalCalls: 0,
    },
    calls: [] as Call[],
  };

  const trackDisposal = (ret: unknown, call: Call): void => {
    if (!ret || (typeof ret !== "object" && typeof ret !== "function")) return;
    if (tracked.has(ret)) return;
    tracked.add(ret);

    let disposing = false;
    const complete = <T>(r: T): T => {
      call.disposalComplete = true;
      return r;
    };

    for (const key of [Symbol.dispose, Symbol.asyncDispose]) {
      const dispose = (ret as any)[key];
      if (typeof dispose !== "function") continue;

      Reflect.defineProperty(ret, key, {
        configurable: true,
        writable: true,
        value(this: unknown) {
          if (disposing) return dispose.call(this);
          disposing = true;
          call.disposalOrdinal = disposalOrd++;
          ctx.stats.disposalCalls += 1;

          if (key === Symbol.dispose) {
            try {
              return complete(dispose.call(this));
            } finally {
              disposing = false;
            }
          }
          return (async () => {
            try {
              return complete(await dispose.call(this));
            } finally {
              disposing = false;
            }
          })();
        },
      });
    }
  };

  const stepFn = async (...params: Params): Promise<Awaited<Ret>> => {
    ctx.stats.calls += 1;
    const { promise, resolve, reject } = Promise.withResolvers<Awaited<Ret>>();
    promise.catch(() => {});
    const call: Call = {
      params: [...params] as Params,
      ret: promise,
    };
    ctx.calls.push(call);

    let ret: Awaited<Ret>;
    try {
      ret = await fn(...params);
    } catch (error) {
      ctx.stats.errors += 1;
      reject(error);
      throw error;
    }

    ctx.stats.successes += 1;
    resolve(ret);
    trackDisposal(ret, call);

    return ret;
  };

  stepFn.stats = () => ctx.stats;
  stepFn.calls = () => ctx.calls;

  return stepFn;
}

export const add = step((a: number, b: number): number => {
  return a + b;
});

export const divide = step(async (a: number, b: number): Promise<number> => {
  if (b === 0) throw new RangeError("division by zero");
  return a / b;
});

export const id = step(<T>(value: T): T => {
  return value;
});

export const nothing = step((): null => {
  return null;
});

export const notDisposable = step((): object => {
  return {};
});

/** Records its disposal, and fails it when named `bad`. */
class Resource implements Disposable {
  constructor(readonly name: string) {}

  [Symbol.dispose](): void {
    if (this.name === "bad") throw new Error("cleanup failed");
  }
}

export const open = step((name: string): Resource => {
  return new Resource(name);
});

export const openFrozen = step((name: string): Resource => {
  return Object.freeze(new Resource(name));
});

class AsyncResource extends Resource implements AsyncDisposable {
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }
}

export const openAsync = step((name: string): AsyncResource => {
  return new AsyncResource(name);
});
