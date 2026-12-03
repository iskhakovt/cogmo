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
});
