import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryVolumeNameLock } from "./volume-name-lock.js";

afterEach(() => {
  vi.useRealTimers();
});

/** A holder that runs until `release` is called. */
function holder() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { until: promise, release: () => resolve() };
}

describe("InMemoryVolumeNameLock", () => {
  it("grants an idle name at once and drops its entry once released", async () => {
    const lock = new InMemoryVolumeNameLock();

    const result = await lock.withNames(["data"], { waitMs: 0 }, async (held) => {
      expect(lock.size).toBe(1);
      return [...held];
    });

    expect(result._unsafeUnwrap()).toEqual(["data"]);
    expect(lock.size).toBe(0);
  });

  it("serves waiters in arrival order", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const order: string[] = [];
    const running = lock.withNames(["data"], { waitMs: null }, async () => {
      order.push("first");
      await first.until;
    });
    const waiters = ["second", "third", "fourth"].map((name) =>
      lock.withNames(["data"], { waitMs: null }, async () => {
        order.push(name);
      }),
    );
    await Promise.resolve();
    expect(order).toEqual(["first"]);

    first.release();
    await Promise.all([running, ...waiters]);

    expect(order).toEqual(["first", "second", "third", "fourth"]);
    expect(lock.size).toBe(0);
  });

  it("does not let a newcomer barge past a waiter when the name is released", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const order: string[] = [];
    const running = lock.withNames(["data"], { waitMs: null }, () => first.until);
    const waiting = lock.withNames(["data"], { waitMs: null }, async () => {
      order.push("waiter");
    });
    first.release();
    await running;
    const newcomer = lock.withNames(["data"], { waitMs: null }, async () => {
      order.push("newcomer");
    });
    await Promise.all([waiting, newcomer]);

    expect(order).toEqual(["waiter", "newcomer"]);
  });

  it("times out a waiter on a held name, which leaves the queue and runs nothing", async () => {
    vi.useFakeTimers();
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const running = lock.withNames(["data"], { waitMs: null }, () => first.until);
    const fn = vi.fn(async () => {});

    const waiting = lock.withNames(["data"], { waitMs: 5_000 }, fn);
    await vi.advanceTimersByTimeAsync(4_999);
    const later = lock.withNames(["data"], { waitMs: null }, async () => "later");
    await vi.advanceTimersByTimeAsync(1);

    expect((await waiting)._unsafeUnwrapErr()).toEqual({ kind: "timed_out", name: "data" });
    expect(fn).not.toHaveBeenCalled();
    first.release();
    await running;
    expect((await later)._unsafeUnwrap()).toBe("later");
    expect(lock.size).toBe(0);
  });

  it("answers a waiter whose signal aborts, and one already aborted, as aborted", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const running = lock.withNames(["data"], { waitMs: null }, () => first.until);
    const controller = new AbortController();

    const waiting = lock.withNames(
      ["data"],
      { waitMs: null, signal: controller.signal },
      async () => {},
    );
    controller.abort();

    expect((await waiting)._unsafeUnwrapErr()).toEqual({ kind: "aborted", name: "data" });
    const late = await lock.withNames(
      ["data"],
      { waitMs: null, signal: controller.signal },
      async () => {},
    );
    expect(late._unsafeUnwrapErr()).toEqual({ kind: "aborted", name: "data" });
    first.release();
    await running;
    expect(lock.size).toBe(0);
  });

  it("releases the name when its holder throws, rethrowing the error", async () => {
    const lock = new InMemoryVolumeNameLock();

    await expect(
      lock.withNames(["data"], { waitMs: null }, async () => {
        throw new Error("store down");
      }),
    ).rejects.toThrow("store down");

    expect(lock.size).toBe(0);
    expect(
      (await lock.withNames(["data"], { waitMs: 0 }, async () => "next"))._unsafeUnwrap(),
    ).toBe("next");
  });

  it("takes several names once each, in name order, and releases the earlier ones when a later one times out", async () => {
    vi.useFakeTimers();
    const lock = new InMemoryVolumeNameLock();
    const b = holder();
    const holdingB = lock.withNames(["b"], { waitMs: null }, () => b.until);

    const both = lock.withNames(["b", "a", "a"], { waitMs: 5_000 }, async () => {});
    await vi.advanceTimersByTimeAsync(0);
    // `a`, first in name order, is held while `b` is waited for.
    const aWhileWaiting = lock.withNames(["a"], { waitMs: 0 }, async () => {});
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await both)._unsafeUnwrapErr()).toEqual({ kind: "timed_out", name: "b" });
    expect((await aWhileWaiting)._unsafeUnwrapErr()).toEqual({ kind: "timed_out", name: "a" });
    expect((await lock.withNames(["a"], { waitMs: 0 }, async () => "a free"))._unsafeUnwrap()).toBe(
      "a free",
    );
    b.release();
    await holdingB;
    expect(lock.size).toBe(0);
  });

  it("runs a nested check under the caller's names without taking them again", async () => {
    const lock = new InMemoryVolumeNameLock();

    const result = await lock.withNames(["data", "logs"], { waitMs: 0 }, (outer) =>
      lock.withNames(["data"], { waitMs: 0, held: outer }, async (inner) => [...inner].sort()),
    );

    expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual(["data", "logs"]);
    expect(lock.size).toBe(0);
  });

  it("keeps names independent", async () => {
    const lock = new InMemoryVolumeNameLock();
    const first = holder();
    const running = lock.withNames(["data"], { waitMs: null }, () => first.until);

    const other = await lock.withNames(["logs"], { waitMs: 0 }, async () => "logs");

    expect(other._unsafeUnwrap()).toBe("logs");
    first.release();
    await running;
  });
});
