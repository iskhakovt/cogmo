import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heartbeating } from "./heartbeat.js";

const context = vi.hoisted(() => ({
  heartbeat: vi.fn<() => void>(),
  controller: new AbortController(),
}));

vi.mock("@temporalio/activity", () => ({
  Context: {
    current: () => ({
      heartbeat: context.heartbeat,
      get cancellationSignal() {
        return context.controller.signal;
      },
    }),
  },
}));

/** Work that settles only when `signal` aborts, or when the test resolves it. */
function pendingWork(signal: AbortSignal): { promise: Promise<string>; finish: () => void } {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  return { promise, finish: () => resolve("done") };
}

describe("heartbeating", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    context.controller = new AbortController();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("heartbeats on entry and every 10 s while the work runs, and stops once it settles", async () => {
    let finish = (): void => undefined;
    const run = heartbeating((signal) => {
      const work = pendingWork(signal);
      finish = work.finish;
      return work.promise;
    });
    expect(context.heartbeat).toHaveBeenCalledTimes(1);

    // Each heartbeat lands inside a 10 s window, so a 1m `heartbeatTimeout` never fires.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(context.heartbeat).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(context.heartbeat).toHaveBeenCalledTimes(7);

    finish();
    expect(await run).toBe("done");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(context.heartbeat).toHaveBeenCalledTimes(7);
  });

  it("hands the work the activity's cancellation signal, so a cancel aborts it", async () => {
    const run = heartbeating((signal) => pendingWork(signal).promise);
    const settled = expect(run).rejects.toThrow("cancelled");

    context.controller.abort(new Error("cancelled"));
    await settled;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(context.heartbeat).toHaveBeenCalledTimes(1);
  });

  it("stops heartbeating when the work throws", async () => {
    await expect(heartbeating(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(context.heartbeat).toHaveBeenCalledTimes(1);
  });
});
