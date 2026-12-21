import type { Context } from "@temporalio/activity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beatRecordOf, heartbeating } from "./heartbeat.js";

const context = vi.hoisted(() => {
  const state = {
    heartbeat: vi.fn<() => void>(),
    controller: new AbortController(),
    // One object per attempt, as the worker's `Context` is.
    current: {} as object,
  };
  return state;
});

vi.mock("@temporalio/activity", () => ({
  Context: { current: () => context.current },
}));

function freshAttempt(): void {
  context.controller = new AbortController();
  context.current = {
    heartbeat: context.heartbeat,
    get cancellationSignal() {
      return context.controller.signal;
    },
  };
}

/** The record of the attempt the mock's `Context.current()` returns. */
function currentRecord() {
  return beatRecordOf(context.current as unknown as Context);
}

/** Work that settles only when `signal` aborts, or when the test resolves it. */
function pendingWork(signal: AbortSignal): { promise: Promise<string>; finish: () => void } {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  return { promise, finish: () => resolve("done") };
}

describe("heartbeating", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    freshAttempt();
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

  it("beats at the interval a call names", async () => {
    let finish = (): void => undefined;
    const run = heartbeating(
      (signal) => {
        const work = pendingWork(signal);
        finish = work.finish;
        return work.promise;
      },
      { intervalMs: 5_000 },
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(context.heartbeat).toHaveBeenCalledTimes(5);
    finish();
    await run;
  });

  it("records the attempt's beats and its longest gap, the last beat to settlement included", async () => {
    let finish = (): void => undefined;
    const run = heartbeating(
      (signal) => {
        const work = pendingWork(signal);
        finish = work.finish;
        return work.promise;
      },
      { intervalMs: 5_000 },
    );
    expect(currentRecord()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    // Two beats after the entry beat, then 4.5 s more: below the interval.
    await vi.advanceTimersByTimeAsync(4_500);
    finish();
    await run;
    expect(currentRecord()).toEqual({ beats: 3, maxBeatGapMs: 5_000 });
  });

  it("records a stall: a work that blocks the event loop past the interval shows as the gap", async () => {
    // A blocked loop: 12 s pass between the entry beat and settlement with no timer run.
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(1_000).mockReturnValue(13_000);
    await heartbeating(async () => "done", { intervalMs: 5_000 });
    now.mockRestore();
    expect(currentRecord()).toEqual({ beats: 1, maxBeatGapMs: 12_000 });
  });

  it("records work that throws, and adds a second run in the same attempt to the first", async () => {
    await vi.advanceTimersByTimeAsync(0);
    const first = heartbeating(async () => {
      await new Promise((resolve) => setTimeout(resolve, 7_000));
      throw new Error("boom");
    });
    const failed = expect(first).rejects.toThrow("boom");
    await vi.advanceTimersByTimeAsync(7_000);
    await failed;
    expect(currentRecord()).toEqual({ beats: 1, maxBeatGapMs: 7_000 });

    const second = heartbeating(() => new Promise<void>((resolve) => setTimeout(resolve, 2_500)), {
      intervalMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(2_500);
    await second;
    // One beat for the first run, three (0 s, 1 s, 2 s) for the second.
    expect(currentRecord()).toEqual({ beats: 4, maxBeatGapMs: 7_000 });
  });

  it("keeps one attempt's record off another's", async () => {
    await heartbeating(async () => "done");
    const firstAttempt = currentRecord();
    freshAttempt();
    expect(firstAttempt).toEqual({ beats: 1, maxBeatGapMs: 0 });
    expect(currentRecord()).toBeUndefined();
  });
});
