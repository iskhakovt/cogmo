import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { fakeRunInTx } from "../../test/factories.js";
import { exitOfFailure, failOwnedTask, ownedWrite } from "./fail-owned-task.js";
import type { CodingStore } from "./store/index.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

const OWNER = { taskId: "task-1", token: "coding-task-start-x@run-1" };
const FAILURE = { reason: "unexpected_error", detail: "runPlanSession failed: Error" } as const;

function deps() {
  const store = mock<CodingStore>();
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  const relay = { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) };
  return { runInTx: fakeRunInTx, store, owedEvents, relay };
}

describe("failOwnedTask", () => {
  it("fails the task under the token, owes task-failed and wakes the relay", async () => {
    const d = deps();
    d.store.failTaskIfOwned.mockResolvedValue({ kind: "failed" });

    expect(await failOwnedTask(d, OWNER, FAILURE)).toEqual({ kind: "failed" });

    expect(d.store.failTaskIfOwned).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      FAILURE,
    );
    expect(d.owedEvents.record).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({ name: "coding/task/failed", id: `task-failed-${OWNER.taskId}` }),
    ]);
    expect(d.relay.wake).toHaveBeenCalledTimes(1);
  });

  it("owes nothing and wakes nothing for a task the run left", async () => {
    const d = deps();
    d.store.failTaskIfOwned.mockResolvedValue({ kind: "left", via: "ended", status: "cancelled" });

    expect(await failOwnedTask(d, OWNER, FAILURE)).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
    expect(d.owedEvents.record).not.toHaveBeenCalled();
    expect(d.relay.wake).not.toHaveBeenCalled();
  });

  it("logs a refused task-failed after the failure commits", async () => {
    const d = deps();
    d.store.failTaskIfOwned.mockResolvedValue({ kind: "failed" });
    d.owedEvents.record.mockResolvedValue([
      { kind: "refused", eventId: `task-failed-${OWNER.taskId}`, reason: "invalid_event" },
    ]);

    expect(await failOwnedTask(d, OWNER, FAILURE)).toEqual({ kind: "failed" });
    expect(log.error).toHaveBeenCalledWith(
      {
        taskId: OWNER.taskId,
        refused: [{ eventId: `task-failed-${OWNER.taskId}`, reason: "invalid_event" }],
      },
      "task-failed refused",
    );
  });
});

describe("exitOfFailure", () => {
  it("reads an earlier attempt's failure under the token as recorded with its reason", () => {
    expect(exitOfFailure({ kind: "ours", reason: "credentials_unavailable" }, FAILURE)).toEqual({
      kind: "recorded",
      reason: "credentials_unavailable",
    });
  });

  it("treats a vanished claimed task as a bug", () => {
    expect(() => exitOfFailure({ kind: "not_found" }, FAILURE)).toThrow(/vanished/);
  });
});

describe("ownedWrite", () => {
  it("is ok for a written field and the run's exit for a task it left", () => {
    expect(ownedWrite({ kind: "written" }).isOk()).toBe(true);
    expect(
      ownedWrite({ kind: "left", via: "moved", status: "executing" })._unsafeUnwrapErr(),
    ).toEqual({ kind: "left", via: "moved", status: "executing" });
  });
});
