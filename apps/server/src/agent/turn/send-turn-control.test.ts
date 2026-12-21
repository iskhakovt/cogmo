import {
  ServiceError,
  type WorkflowClient,
  type WorkflowHandle,
  WorkflowNotFoundError,
  WorkflowUpdateFailedError,
  WorkflowUpdateRPCTimeoutOrCancelledError,
} from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { err, ok } from "neverthrow";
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

const DEADLINE = new Date("2026-12-21T12:00:20.000Z");

const SEND: TurnControlSend = {
  executionKey: "handle-message:turn-wake-1",
  updateId: "update-1",
  request: { action: "resume_now", generation: 2 },
  deadline: DEADLINE,
};

function client() {
  const handle = mock<WorkflowHandle>();
  const workflow = mock<Pick<WorkflowClient, "getHandle" | "withDeadline">>();
  workflow.getHandle.mockReturnValue(handle);
  workflow.withDeadline.mockImplementation((_deadline, fn) => fn());
  return { workflow, handle };
}

function rejection(type: string): WorkflowUpdateFailedError {
  return new WorkflowUpdateFailedError(
    "Workflow Update failed",
    ApplicationFailure.nonRetryable(type, type),
  );
}

/** gRPC's `UNAVAILABLE` and `PERMISSION_DENIED`. */
const UNAVAILABLE = 14;
const PERMISSION_DENIED = 7;

/** A gRPC failure with `code`, as the client wraps one in a `ServiceError`. */
function grpcFailure(code: number): ServiceError {
  const cause = Object.assign(new Error("call failed"), {
    code,
    details: "call failed",
    metadata: {},
  });
  return new ServiceError("Workflow Update failed", { cause });
}

describe("temporalTurnControl", () => {
  it.each([
    [{ kind: "resumed" }],
    [{ kind: "abandoned" }],
    [{ kind: "superseded", by: "deadline" }],
  ])("returns the answer %j of the update sent to the execution key", async (answer) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockResolvedValue(answer);

    expect(await temporalTurnControl(workflow).send(SEND)).toEqual(
      ok({ kind: "answered", answer }),
    );
    expect(workflow.getHandle).toHaveBeenCalledWith("handle-message:turn-wake-1");
    expect(handle.executeUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "turnControl" }),
      { args: [{ action: "resume_now", generation: 2 }], updateId: "update-1" },
    );
  });

  it("sends the update under the send's deadline", async () => {
    const { workflow, handle } = client();
    let underDeadline = false;
    workflow.withDeadline.mockImplementation(async (_deadline, fn) => {
      underDeadline = true;
      try {
        return await fn();
      } finally {
        underDeadline = false;
      }
    });
    handle.executeUpdate.mockImplementation(async () => {
      expect(underDeadline).toBe(true);
      return { kind: "resumed" };
    });

    await temporalTurnControl(workflow).send(SEND);
    expect(workflow.withDeadline).toHaveBeenCalledExactlyOnceWith(DEADLINE, expect.any(Function));
    expect(handle.executeUpdate).toHaveBeenCalledOnce();
  });

  it.each(TURN_CONTROL_REJECTIONS)("returns the validator's %s rejection", async (reason) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(rejection(reason));

    expect(await temporalTurnControl(workflow).send(SEND)).toEqual(
      ok({ kind: "rejected", reason }),
    );
  });

  it("reads a closed or unknown workflow as not_running", async () => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(
      new WorkflowNotFoundError("", SEND.executionKey, undefined),
    );

    expect(await temporalTurnControl(workflow).send(SEND)).toEqual(ok({ kind: "not_running" }));
  });

  it.each([
    ["the deadline", new WorkflowUpdateRPCTimeoutOrCancelledError("timeout")],
    ["a server it can't reach", grpcFailure(UNAVAILABLE)],
  ])("returns unreachable for %s", async (_label, error) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(error);

    expect(await temporalTurnControl(workflow).send(SEND)).toEqual(err({ kind: "unreachable" }));
  });

  it.each([
    ["a failure of another type", rejection("Error")],
    ["the validator's refusal of a request outside the contract", rejection("invalid_request")],
    ["an update failure with no cause", new WorkflowUpdateFailedError("failed", undefined)],
    ["another gRPC failure", grpcFailure(PERMISSION_DENIED)],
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
  const PHASE = ok<TurnControlSent>({ kind: "rejected", reason: "phase" });
  const RESUMED = ok<TurnControlSent>({ kind: "answered", answer: { kind: "resumed" } });

  function retry(): PhaseRetry {
    return { ...PHASE_RETRIES, wait: vi.fn(async () => undefined) };
  }

  it("resends a phase rejection under the same update id and deadline, a second apart", async () => {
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

  it.each([
    ["an answer", RESUMED],
    ["another rejection", ok<TurnControlSent>({ kind: "rejected", reason: "stale_generation" })],
    ["not_running", ok<TurnControlSent>({ kind: "not_running" })],
    ["unreachable", err({ kind: "unreachable" as const })],
  ])("returns %s without a resend", async (_label, sent) => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValue(sent);
    const phaseRetry = retry();

    expect(await sendTurnControl({ turnControl, phaseRetry }, SEND)).toEqual(sent);
    expect(turnControl.send).toHaveBeenCalledTimes(1);
    expect(phaseRetry.wait).not.toHaveBeenCalled();
  });

  it("returns unreachable on a resend after a phase rejection", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send
      .mockResolvedValueOnce(PHASE)
      .mockResolvedValueOnce(err({ kind: "unreachable" }));

    expect(await sendTurnControl({ turnControl, phaseRetry: retry() }, SEND)).toEqual(
      err({ kind: "unreachable" }),
    );
    expect(turnControl.send).toHaveBeenCalledTimes(2);
  });
});
