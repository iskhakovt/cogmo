import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryVolumeNameLock, type VolumeNameLock } from "./volume-name-lock.js";

afterEach(() => {
  vi.useRealTimers();
});

/** A holder that runs until `release` is called. */
function holder() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { until: promise, release: () => resolve() };
}

/** Whether `name` is free: a try with no wait gets it. */
async function isFree(lock: VolumeNameLock, name: string): Promise<boolean> {
  return (await lock.withName(name, { waitMs: 0 }, async () => undefined)).isOk();
}

describe("InMemoryVolumeNameLock", () => {
  it("grants an idle name at once, hands the holder its name, and frees it once released", async () => {
    const lock = new InMemoryVolumeNameLock();

    const result = await lock.withName("data", { waitMs: 0 }, async (held) => {
      expect(await isFree(lock, "data")).toBe(false);
      return held.name;
    });

    expect(result._unsafeUnwrap()).toBe("data");
    expect(await isFree(lock, "data")).toBe(true);
  });

  it("serves waiters in arrival order", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const order: string[] = [];
    const running = lock.withName("data", { waitMs: null }, async () => {
      order.push("first");
      await first.until;
    });
    const waiters = ["second", "third", "fourth"].map((name) =>
      lock.withName("data", { waitMs: null }, async () => {
        order.push(name);
      }),
    );
    await Promise.resolve();
    expect(order).toEqual(["first"]);

    first.release();
    await Promise.all([running, ...waiters]);

    expect(order).toEqual(["first", "second", "third", "fourth"]);
    expect(await isFree(lock, "data")).toBe(true);
  });

  it("does not let a newcomer barge past a waiter when the name is released", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const order: string[] = [];
    const running = lock.withName("data", { waitMs: null }, () => first.until);
    const waiting = lock.withName("data", { waitMs: null }, async () => {
      order.push("waiter");
    });
    first.release();
    await running;
    const newcomer = lock.withName("data", { waitMs: null }, async () => {
      order.push("newcomer");
    });
    await Promise.all([waiting, newcomer]);

    expect(order).toEqual(["waiter", "newcomer"]);
  });

  it("times out a waiter on a held name, which leaves the queue and runs nothing", async () => {
    vi.useFakeTimers();
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const running = lock.withName("data", { waitMs: null }, () => first.until);
    const fn = vi.fn(async () => {});

    const waiting = lock.withName("data", { waitMs: 5_000 }, fn);
    await vi.advanceTimersByTimeAsync(4_999);
    const later = lock.withName("data", { waitMs: null }, async () => "later");
    await vi.advanceTimersByTimeAsync(1);

    expect((await waiting)._unsafeUnwrapErr()).toEqual({ kind: "timed_out", name: "data" });
    expect(fn).not.toHaveBeenCalled();
    first.release();
    await running;
    expect((await later)._unsafeUnwrap()).toBe("later");
    expect(await isFree(lock, "data")).toBe(true);
  });

  it("releases the name when its holder throws, rethrowing the error", async () => {
    const lock = new InMemoryVolumeNameLock();

    await expect(
      lock.withName("data", { waitMs: null }, async () => {
        throw new Error("store down");
      }),
    ).rejects.toThrow("store down");

    expect(await isFree(lock, "data")).toBe(true);
  });

  it("keeps names independent", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const running = lock.withName("data", { waitMs: null }, () => first.until);

    expect(await isFree(lock, "logs")).toBe(true);
    expect(await isFree(lock, "data")).toBe(false);
    first.release();
    await running;
  });

  it("takes several names in name order, once each, and releases them all", async () => {
    const lock = new InMemoryVolumeNameLock();
    const held = await lock.withNames(
      ["b", "a", "b"],
      { waitMs: 0, within: null, signal: null },
      async ({ names }) => {
        expect(await isFree(lock, "a")).toBe(false);
        expect(await isFree(lock, "b")).toBe(false);
        return [...names];
      },
    );

    expect(held._unsafeUnwrap()).toEqual(["a", "b"]);
    expect(await isFree(lock, "a")).toBe(true);
    expect(await isFree(lock, "b")).toBe(true);
  });

  it("waits for the earlier name holding none of the later ones, so crossing holders never deadlock", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const running = lock.withName("a", { waitMs: null }, () => first.until);
    const fn = vi.fn(async () => {});

    const waiting = lock.withNames(["b", "a"], { waitMs: null, within: null, signal: null }, fn);
    await Promise.resolve();

    expect(await isFree(lock, "b")).toBe(true);
    first.release();
    await Promise.all([running, waiting]);
    expect(fn).toHaveBeenCalledOnce();
  });

  it("runs a nested holder under the names its caller holds, taking only the others", async () => {
    const lock = new InMemoryVolumeNameLock();

    const result = await lock.withNames(
      ["data"],
      { waitMs: 0, within: null, signal: null },
      (outer) =>
        lock.withNames(
          ["data", "logs"],
          { waitMs: 0, within: outer, signal: null },
          async (inner) => {
            expect(await isFree(lock, "logs")).toBe(false);
            return [...inner.names];
          },
        ),
    );

    expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual(["data", "logs"]);
    expect(await isFree(lock, "data")).toBe(true);
    expect(await isFree(lock, "logs")).toBe(true);
  });

  it("times out on a later busy name, releasing the earlier ones it took and running nothing", async () => {
    vi.useFakeTimers();
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const running = lock.withName("b", { waitMs: null }, () => first.until);
    const fn = vi.fn(async () => {});

    const waiting = lock.withNames(["a", "b"], { waitMs: 5_000, within: null, signal: null }, fn);
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await waiting)._unsafeUnwrapErr()).toEqual({ kind: "timed_out", name: "b" });
    expect(fn).not.toHaveBeenCalled();
    expect(await isFree(lock, "a")).toBe(true);
    first.release();
    await running;
  });

  it("releases every name it took when its holder throws", async () => {
    const lock = new InMemoryVolumeNameLock();

    await expect(
      lock.withNames(["a", "b"], { waitMs: null, within: null, signal: null }, async () => {
        throw new Error("store down");
      }),
    ).rejects.toThrow("store down");

    expect(await isFree(lock, "a")).toBe(true);
    expect(await isFree(lock, "b")).toBe(true);
  });

  it("hands a nested holder its caller's names along with its own", async () => {
    const lock = new InMemoryVolumeNameLock();

    const result = await lock.withNames(
      ["data", "logs"],
      { waitMs: 0, within: null, signal: null },
      (outer) =>
        lock.withNames(["cache"], { waitMs: 0, within: outer, signal: null }, async (inner) =>
          [...inner.names].sort(),
        ),
    );

    expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual(["cache", "data", "logs"]);
  });

  it("leaves the queue at once when its signal aborts, releasing the names it took and running nothing", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const running = lock.withName("b", { waitMs: null }, () => first.until);
    const fn = vi.fn(async () => {});
    const abort = new AbortController();

    const waiting = lock.withNames(
      ["a", "b"],
      { waitMs: null, within: null, signal: abort.signal },
      fn,
    );
    await Promise.resolve();
    abort.abort();

    expect((await waiting)._unsafeUnwrapErr()).toEqual({ kind: "aborted", name: "b" });
    expect(fn).not.toHaveBeenCalled();
    expect(await isFree(lock, "a")).toBe(true);
    first.release();
    await running;
    expect(await isFree(lock, "b")).toBe(true);
  });

  it("takes nothing for a signal already aborted, even on a free name", async () => {
    const lock = new InMemoryVolumeNameLock();
    const fn = vi.fn(async () => {});

    const locked = await lock.withNames(
      ["a"],
      { waitMs: null, within: null, signal: AbortSignal.abort() },
      fn,
    );

    expect(locked._unsafeUnwrapErr()).toEqual({ kind: "aborted", name: "a" });
    expect(fn).not.toHaveBeenCalled();
  });
});
