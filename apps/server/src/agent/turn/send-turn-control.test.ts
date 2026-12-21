import {
  type WorkflowClient,
  type WorkflowHandle,
  WorkflowNotFoundError,
  WorkflowUpdateFailedError,
  WorkflowUpdateRPCTimeoutOrCancelledError,
} from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { TURN_CONTROL_REJECTIONS } from "../handle-message/turn-control.js";
import {
  PHASE_RETRIES,
  type PhaseRetry,
  sendTurnControl,
  type TurnControlPort,
  type TurnControlSend,
  type TurnControlSent,
  temporalTurnControl,
} from "./send-turn-control.js";

const SEND: TurnControlSend = {
  executionKey: "handle-message:turn-wake-1",
  updateId: "update-1",
  request: { action: "resume_now", generation: 2 },
};

function client() {
  const handle = mock<WorkflowHandle>();
  const workflow = mock<Pick<WorkflowClient, "getHandle">>();
  workflow.getHandle.mockReturnValue(handle);
  return { workflow, handle };
}

function rejection(type: string): WorkflowUpdateFailedError {
  return new WorkflowUpdateFailedError(
    "Workflow Update failed",
    ApplicationFailure.nonRetryable(type, type),
  );
}

describe("temporalTurnControl", () => {
  it.each([
    [{ kind: "resumed" }],
    [{ kind: "abandoned" }],
    [{ kind: "superseded", by: "deadline" }],
  ])("returns the answer %j of the update sent to the execution key", async (answer) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockResolvedValue(answer);

    expect(await temporalTurnControl(workflow).send(SEND)).toEqual({ kind: "answered", answer });
    expect(workflow.getHandle).toHaveBeenCalledWith("handle-message:turn-wake-1");
    expect(handle.executeUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "turnControl" }),
      { args: [{ action: "resume_now", generation: 2 }], updateId: "update-1" },
    );
  });

  it.each(TURN_CONTROL_REJECTIONS)("returns the validator's %s rejection", async (reason) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(rejection(reason));

    expect(await temporalTurnControl(workflow).send(SEND)).toEqual({ kind: "rejected", reason });
  });

  it("reads a closed or unknown workflow as not_running", async () => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(
      new WorkflowNotFoundError("", SEND.executionKey, undefined),
    );

    expect(await temporalTurnControl(workflow).send(SEND)).toEqual({ kind: "not_running" });
  });

  it.each([
    ["a failure of another type", rejection("Error")],
    ["an update failure with no cause", new WorkflowUpdateFailedError("failed", undefined)],
    ["an RPC timeout", new WorkflowUpdateRPCTimeoutOrCancelledError("timeout")],
    ["any other error", new Error("connection reset")],
  ])("propagates %s", async (_label, error) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(error);

    await expect(temporalTurnControl(workflow).send(SEND)).rejects.toBe(error);
  });

  it("refuses an answer outside the contract", async () => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockResolvedValue({ kind: "superseded", by: "interrupt" });

    await expect(temporalTurnControl(workflow).send(SEND)).rejects.toThrow();
  });
});

describe("sendTurnControl", () => {
  const PHASE: TurnControlSent = { kind: "rejected", reason: "phase" };
  const RESUMED: TurnControlSent = { kind: "answered", answer: { kind: "resumed" } };

  function retry(): PhaseRetry {
    return { ...PHASE_RETRIES, wait: vi.fn(async () => undefined) };
  }

  it("resends a phase rejection under the same update id, a second apart", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValueOnce(PHASE).mockResolvedValueOnce(RESUMED);
    const phaseRetry = retry();

    expect(await sendTurnControl({ turnControl, phaseRetry }, SEND)).toEqual(RESUMED);
    expect(turnControl.send.mock.calls).toEqual([[SEND], [SEND]]);
    expect(phaseRetry.wait).toHaveBeenCalledExactlyOnceWith(1_000);
  });

  it("returns the phase rejection after three retries", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValue(PHASE);
    const phaseRetry = retry();

    expect(await sendTurnControl({ turnControl, phaseRetry }, SEND)).toEqual(PHASE);
    expect(turnControl.send).toHaveBeenCalledTimes(4);
    expect(phaseRetry.wait).toHaveBeenCalledTimes(3);
  });

  it.each<[string, TurnControlSent]>([
    ["an answer", RESUMED],
    ["another rejection", { kind: "rejected", reason: "stale_generation" }],
    ["not_running", { kind: "not_running" }],
  ])("returns %s without a resend", async (_label, sent) => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValue(sent);
    const phaseRetry = retry();

    expect(await sendTurnControl({ turnControl, phaseRetry }, SEND)).toEqual(sent);
    expect(turnControl.send).toHaveBeenCalledTimes(1);
    expect(phaseRetry.wait).not.toHaveBeenCalled();
  });
});
