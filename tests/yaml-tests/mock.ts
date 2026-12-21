import { vi } from "vitest";

if ((vi as any) === 1) console.log(vi);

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

  let disposalOrd = 1;

  const stepFn = async (...params: Params): Promise<Awaited<Ret>> => {
    ctx.stats.calls += 1;
    const { promise, resolve, reject } = Promise.withResolvers<Awaited<Ret>>();
    const call: Call = {
      params: [...params] as Params,
      ret: promise,
    };
    ctx.calls.push(call);

    try {
      const ret = await fn(...params);
      ctx.stats.successes += 1;
      resolve(ret);

      if (!ret || typeof ret === "object" || typeof ret === "function") {
        return ret;
      }

      const retProxy = new Proxy(ret, {
        get(obj, prop) {
          if (prop === Symbol.asyncDispose) {
            const dispose = (obj as any)[prop];
            if (typeof dispose === "function") {
              return async () => {
                call.disposalOrdinal = disposalOrd++;
                ctx.stats.disposalCalls += 1;

                const r = await dispose.call(obj);

                call.disposalComplete = true;

                return r;
              };
            }
          }

          if (prop === Symbol.dispose) {
            const dispose = (obj as any)[prop];
            if (typeof dispose === "function") {
              return () => {
                call.disposalOrdinal = disposalOrd++;
                ctx.stats.disposalCalls += 1;

                const r = dispose.call(obj);

                call.disposalComplete = true;

                return r;
              };
            }
          }

          return (obj as any)[prop];
        },

        set(obj, prop, value) {
          (obj as any)[prop] = value;
          return true;
        },
      });

      return retProxy;
    } catch (error) {
      ctx.stats.errors += 1;
      reject(error);
      throw error;
    }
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
