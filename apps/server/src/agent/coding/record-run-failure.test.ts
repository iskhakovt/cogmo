import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { fakeRunInTx } from "../../test/factories.js";
import { recordRunFailure } from "./record-run-failure.js";
import type { CodingStore } from "./store/index.js";

const OWNER = { taskId: "task-1", token: "coding-task-start-x@run-1" };

function deps() {
  const store = mock<CodingStore>();
  store.failTaskIfOwned.mockResolvedValue({ kind: "failed" });
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  return {
    runInTx: fakeRunInTx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
  };
}

describe("recordRunFailure", () => {
  it.each([
    [
      { kind: "lost", activity: "runPlanSession" } as const,
      { reason: "run_terminated", detail: "runPlanSession was lost before it reported" },
    ],
    [
      { kind: "failed", activity: "createTaskSandbox", type: "Error" } as const,
      { reason: "unexpected_error", detail: "createTaskSandbox failed: Error" },
    ],
    [{ kind: "cancelled" } as const, { reason: "run_terminated", detail: "the run was cancelled" }],
  ])("records %o with fixed text, under the token", async (cause, failure) => {
    const d = deps();

    expect(await recordRunFailure(d, { ...OWNER, cause })).toEqual({
      kind: "recorded",
      reason: failure.reason,
    });
    expect(d.store.failTaskIfOwned).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      failure,
    );
  });

  it("returns the left exit when the run no longer owns the task", async () => {
    const d = deps();
    d.store.failTaskIfOwned.mockResolvedValue({ kind: "left", via: "ended", status: "cancelled" });

    expect(await recordRunFailure(d, { ...OWNER, cause: { kind: "cancelled" } })).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
    expect(d.owedEvents.record).not.toHaveBeenCalled();
  });
});
