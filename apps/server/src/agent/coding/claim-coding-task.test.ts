import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import { claimCodingTask } from "./claim-coding-task.js";
import type { CodingStore } from "./store/index.js";

const OWNER = { taskId: "task-1", token: "coding-task-start-x@run-1" };

function storeReturning(result: Awaited<ReturnType<CodingStore["transitionTaskStatus"]>>) {
  const store = mock<CodingStore>();
  store.transitionTaskStatus.mockResolvedValue(result);
  return store;
}

describe("claimCodingTask", () => {
  it("claims queued → planning, stamping the token", async () => {
    const store = storeReturning({ kind: "transitioned" });

    expect(
      await claimCodingTask({ runInTx: fakeRunInTx, store }, { ...OWNER, claim: "plan" }),
    ).toEqual({ kind: "owned" });
    expect(store.transitionTaskStatus).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      "queued",
      "planning",
      { claim: OWNER.token },
    );
  });

  it("reads its own landed claim as owned", async () => {
    const store = storeReturning({
      kind: "stale",
      status: "planning",
      claimedByRunId: OWNER.token,
    });

    expect(
      await claimCodingTask({ runInTx: fakeRunInTx, store }, { ...OWNER, claim: "plan" }),
    ).toEqual({ kind: "owned" });
  });

  it("loses to another execution's claim, a moved task or a missing row", async () => {
    const other = storeReturning({ kind: "stale", status: "planning", claimedByRunId: "x@run-2" });
    const moved = storeReturning({
      kind: "stale",
      status: "cancelled",
      claimedByRunId: OWNER.token,
    });
    const gone = storeReturning({ kind: "not_found" });
    const claim = { ...OWNER, claim: "plan" as const };

    expect(await claimCodingTask({ runInTx: fakeRunInTx, store: other }, claim)).toEqual({
      kind: "lost",
      status: "planning",
    });
    expect(await claimCodingTask({ runInTx: fakeRunInTx, store: moved }, claim)).toEqual({
      kind: "lost",
      status: "cancelled",
    });
    expect(await claimCodingTask({ runInTx: fakeRunInTx, store: gone }, claim)).toEqual({
      kind: "lost",
      status: null,
    });
  });
});
