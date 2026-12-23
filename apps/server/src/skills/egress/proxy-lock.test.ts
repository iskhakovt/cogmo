import type { Sql } from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { egressProxyLock } from "./proxy-lock.js";

/** A client that answers the lock's first query with `first`, and is asked nothing else. */
function client(first: Promise<unknown>) {
  const end = vi.fn(async () => undefined);
  const session = Object.assign(() => first, { end, options: { parsers: {}, serializers: {} } });
  return { end, connect: () => session as unknown as Sql };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("egressProxyLock", () => {
  it("closes its connection when the lock is another's", async () => {
    const { end, connect } = client(Promise.resolve([{ taken: false }]));

    expect(await egressProxyLock(connect).tryTake()).toBeNull();
    expect(end).toHaveBeenCalledOnce();
  });

  it("closes its connection when the database refuses it", async () => {
    const { end, connect } = client(Promise.reject(new Error("database down")));

    await expect(egressProxyLock(connect).tryTake()).rejects.toThrow("database down");
    expect(end).toHaveBeenCalledOnce();
  });

  it("gives up on a database that does not answer", async () => {
    vi.useFakeTimers();
    const { end, connect } = client(new Promise(() => {}));
    // `AbortSignal.timeout` runs on a clock fake timers do not reach.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("timed out")), ms);
      return controller.signal;
    });
    const taken = expect(egressProxyLock(connect).tryTake()).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(10_000);

    await taken;
    expect(end).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });

  it("does not hold a lock it cannot ask about", async () => {
    // The fake answers no query of Drizzle's, as a closed connection answers none.
    const { connect } = client(Promise.resolve([{ taken: true }]));
    const held = await egressProxyLock(connect).tryTake();

    expect(await held?.held()).toBe(false);
    await expect(held?.runInTx(async () => "written")).rejects.toThrow();
  });
});
