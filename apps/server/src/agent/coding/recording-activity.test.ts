import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { fakeRunInTx } from "../../test/factories.js";
import { recordingActivity } from "./recording-activity.js";
import type { CodingStore } from "./store/index.js";

const OWNER = { taskId: "task-1", token: "coding-task-start-x@run-1" };

function harness(opts: { aborted?: boolean } = {}) {
  const store = mock<CodingStore>();
  store.failTaskIfOwned.mockResolvedValue({ kind: "failed" });
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  const controller = new AbortController();
  if (opts.aborted === true) controller.abort();
  const deps = {
    runInTx: fakeRunInTx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    cancellationSignal: () => controller.signal,
  };
  return { deps, store, owedEvents };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected the activity to throw");
    },
    (thrown: unknown) => thrown,
  );
}

describe("recordingActivity", () => {
  it("returns the use case's value and its exit as outcomes", async () => {
    const h = harness();
    const value = recordingActivity("a", h.deps, async () => ok("done"));
    const exit = recordingActivity("a", h.deps, async () =>
      err({ kind: "left", via: "ended", status: "cancelled" } as const),
    );

    expect(await value(OWNER)).toEqual({ ok: true, value: "done" });
    expect(await exit(OWNER)).toEqual({
      ok: false,
      error: { kind: "left", via: "ended", status: "cancelled" },
    });
    expect(h.store.failTaskIfOwned).not.toHaveBeenCalled();
  });

  it("records a throw as unexpected_error under the token, owing task-failed", async () => {
    const h = harness();
    const activity = recordingActivity("createTaskSandbox", h.deps, async () => {
      throw new Error("POST https://user:s3cret@host/x failed");
    });

    const thrown = await failureOf(activity(OWNER));

    expect(h.store.failTaskIfOwned).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      { reason: "unexpected_error", detail: "POST https://REDACTED@host/x failed" },
    );
    expect(h.owedEvents.record).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        name: "coding/task/failed",
        data: { taskId: OWNER.taskId, reason: "unexpected_error" },
      }),
    ]);
    expect(thrown).toBeInstanceOf(ApplicationFailure);
    if (!(thrown instanceof ApplicationFailure)) throw new Error("type guard");
    expect(thrown.type).toBe("recorded_at_source");
    expect(thrown.nonRetryable).toBe(true);
    // Ids and kinds only: the throw's text stays in Postgres.
    expect(thrown.details).toEqual([
      { kind: "recorded_at_source", exit: { kind: "recorded", reason: "unexpected_error" } },
    ]);
    expect(thrown.message).toBe("recorded_at_source");
  });

  it("carries the left exit when the throw's run no longer owns the task", async () => {
    const h = harness();
    h.store.failTaskIfOwned.mockResolvedValue({ kind: "left", via: "moved", status: "executing" });
    const activity = recordingActivity("a", h.deps, async () => {
      throw new Error("boom");
    });

    const thrown = await failureOf(activity(OWNER));

    if (!(thrown instanceof ApplicationFailure)) throw new Error("type guard");
    expect(thrown.details).toEqual([
      {
        kind: "recorded_at_source",
        exit: { kind: "left", via: "moved", status: "executing" },
      },
    ]);
    expect(h.owedEvents.record).not.toHaveBeenCalled();
  });

  it("passes the worker's cancellation through untouched, recording nothing", async () => {
    const h = harness({ aborted: true });
    const cancelled = new CancelledFailure("cancelled");
    const activity = recordingActivity("a", h.deps, async () => {
      throw cancelled;
    });

    expect(await failureOf(activity(OWNER))).toBe(cancelled);
    expect(h.store.failTaskIfOwned).not.toHaveBeenCalled();
  });

  it("records a cancellation-shaped throw when the activity was not cancelled", async () => {
    const h = harness();
    const activity = recordingActivity("a", h.deps, async () => {
      throw new CancelledFailure("stray");
    });

    const thrown = await failureOf(activity(OWNER));

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(h.store.failTaskIfOwned).toHaveBeenCalledTimes(1);
  });

  it("throws a plain error naming the activity when the recording write fails", async () => {
    const h = harness();
    h.store.failTaskIfOwned.mockRejectedValue(new Error("db down"));
    const activity = recordingActivity("parkPlan", h.deps, async () => {
      throw new Error("boom");
    });

    const thrown = await failureOf(activity(OWNER));

    expect(thrown).not.toBeInstanceOf(ApplicationFailure);
    expect(thrown).toEqual(new Error("parkPlan failed"));
  });
});
