import { CancelledFailure } from "@temporalio/common";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import type { CodingStore, CodingTaskStatus } from "./store/index.js";
import { type WatchedRun, watchedWork } from "./task-watch.js";

const TOKEN = "coding-task-start-x@run-1";
const RUN: WatchedRun = { taskId: "task-1", token: TOKEN, live: ["planning"] };

function store(...claims: Array<{ status: CodingTaskStatus; claimedByRunId: string | null }>) {
  const s = mock<Pick<CodingStore, "getTaskClaim">>();
  const queue = [...claims];
  s.getTaskClaim.mockImplementation(async () => (queue.length > 1 ? queue.shift() : queue[0]));
  return s;
}

/** Work that ends only when its signal aborts. */
function untilAborted(signal: AbortSignal): Promise<string> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

const OWNED = { status: "planning" as const, claimedByRunId: TOKEN };
const bounds = (cancellation = new AbortController().signal) => ({ cancellation, intervalMs: 5 });

describe("watchedWork", () => {
  it("returns the work's value while the run owns the task", async () => {
    const result = await watchedWork(
      { runInTx: fakeRunInTx, store: store(OWNED) },
      RUN,
      bounds(),
      async () => "done",
    );

    expect(result._unsafeUnwrap()).toBe("done");
  });

  it("starts no work for a task the run already left", async () => {
    let started = false;
    const result = await watchedWork(
      { runInTx: fakeRunInTx, store: store({ status: "cancelled", claimedByRunId: TOKEN }) },
      RUN,
      bounds(),
      async () => {
        started = true;
        return "done";
      },
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "left", via: "ended", status: "cancelled" });
    expect(started).toBe(false);
  });

  it("aborts the work once a later read finds another run's token, dropping its outcome", async () => {
    const result = await watchedWork(
      {
        runInTx: fakeRunInTx,
        store: store(OWNED, OWNED, { status: "planning", claimedByRunId: "other@run-2" }),
      },
      RUN,
      bounds(),
      untilAborted,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "left", via: "moved", status: "planning" });
  });

  it("aborts the work once the task leaves the live statuses", async () => {
    const result = await watchedWork(
      {
        runInTx: fakeRunInTx,
        store: store(OWNED, { status: "awaiting_approval", claimedByRunId: TOKEN }),
      },
      RUN,
      bounds(),
      untilAborted,
    );

    expect(result._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "moved",
      status: "awaiting_approval",
    });
  });

  it("keeps the work running through a failed read", async () => {
    const s = mock<Pick<CodingStore, "getTaskClaim">>();
    s.getTaskClaim
      .mockResolvedValueOnce(OWNED)
      .mockRejectedValueOnce(new Error("db blip"))
      .mockResolvedValue(OWNED);
    const result = await watchedWork(
      { runInTx: fakeRunInTx, store: s },
      RUN,
      bounds(),
      () => new Promise((resolve) => setTimeout(() => resolve("done"), 40)),
    );

    expect(result._unsafeUnwrap()).toBe("done");
    expect(s.getTaskClaim.mock.calls.length).toBeGreaterThan(2);
  });

  it("throws a CancelledFailure when Temporal cancels the work in flight", async () => {
    const cancellation = new AbortController();
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const work = watchedWork(
      { runInTx: fakeRunInTx, store: store(OWNED) },
      RUN,
      bounds(cancellation.signal),
      (signal) => {
        started();
        return untilAborted(signal);
      },
    );
    await running;
    cancellation.abort();

    await expect(work).rejects.toBeInstanceOf(CancelledFailure);
  });

  it("throws a CancelledFailure when Temporal cancels during the entry read", async () => {
    const cancellation = new AbortController();
    const work = watchedWork(
      { runInTx: fakeRunInTx, store: store(OWNED) },
      RUN,
      bounds(cancellation.signal),
      untilAborted,
    );
    cancellation.abort();

    await expect(work).rejects.toBeInstanceOf(CancelledFailure);
  });

  it("rethrows the work's own throw", async () => {
    await expect(
      watchedWork({ runInTx: fakeRunInTx, store: store(OWNED) }, RUN, bounds(), async () => {
        throw new Error("cli crashed");
      }),
    ).rejects.toThrow("cli crashed");
  });

  it("throws when the task vanished before the work started", async () => {
    const s = mock<Pick<CodingStore, "getTaskClaim">>();
    s.getTaskClaim.mockResolvedValue(undefined);

    await expect(
      watchedWork({ runInTx: fakeRunInTx, store: s }, RUN, bounds(), async () => "done"),
    ).rejects.toThrow("vanished");
  });
});
