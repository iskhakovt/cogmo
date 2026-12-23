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
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { manualTimer } from "../../test/factories.js";
import { TURN_CONTROL_REJECTIONS } from "../handle-message/turn-control.js";
import {
  type Deadline,
  deadlineTimer,
  PHASE_RETRIES,
  type PhaseRetry,
  sendTurnControl,
  type TurnControlPort,
  type TurnControlSend,
  type TurnControlSent,
  temporalTurnControl,
} from "./send-turn-control.js";

/** A send under `deadline`. */
function sendUnder(deadline: Deadline): TurnControlSend {
  return {
    executionKey: "handle-message:turn-wake-1",
    updateId: "update-1",
    request: { action: "resume_now", generation: 2 },
    deadline,
  };
}

/** A send under a 20 s deadline that never passes within a test. */
const SEND = sendUnder(manualTimer().timer.start(20_000));

/** `promise`, or "still pending" when it hasn't settled within half a second. */
function settledSoon<T>(promise: Promise<T>): Promise<T | "still pending"> {
  return Promise.race([
    promise,
    new Promise<"still pending">((resolve) => setTimeout(() => resolve("still pending"), 500)),
  ]);
}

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

/** gRPC's `UNAVAILABLE`, `RESOURCE_EXHAUSTED` and `PERMISSION_DENIED`. */
const UNAVAILABLE = 14;
const RESOURCE_EXHAUSTED = 8;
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
    [{ kind: "superseded", by: "interrupt" }],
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
    expect(workflow.withDeadline).toHaveBeenCalledExactlyOnceWith(
      expect.any(Date),
      expect.any(Function),
    );
    // The RPC's bound is the time the deadline has left.
    const [bound] = expectDefined(workflow.withDeadline.mock.calls[0], "withDeadline call");
    const boundMs = new Date(bound).getTime() - Date.now();
    expect(boundMs).toBeGreaterThan(19_000);
    expect(boundMs).toBeLessThanOrEqual(20_000);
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
    ["a server refusing for its rate limit or update capacity", grpcFailure(RESOURCE_EXHAUSTED)],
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

  it("ends a call that never settles unreachable when its deadline fires", async () => {
    const { workflow, handle } = client();
    // The connection retries a failing call and then blocks: the call never settles.
    handle.executeUpdate.mockReturnValue(new Promise(() => undefined));
    const { timer, expire } = manualTimer();

    const sent = temporalTurnControl(workflow).send(sendUnder(timer.start(20_000)));
    expire();
    expect(await settledSoon(sent)).toEqual(err({ kind: "unreachable" }));
  });

  it("sends nothing once the clock has passed the deadline", async () => {
    const { workflow, handle } = client();
    const { timer, advance } = manualTimer();
    const deadline = timer.start(20_000);
    advance(20_000);

    expect(await settledSoon(temporalTurnControl(workflow).send(sendUnder(deadline)))).toEqual(
      err({ kind: "unreachable" }),
    );
    expect(handle.executeUpdate).not.toHaveBeenCalled();
  });

  it("sends nothing once the deadline has fired, though the clock hasn't reached it", async () => {
    const { workflow, handle } = client();
    const { timer, expire } = manualTimer();
    const deadline = timer.start(20_000);
    expire();

    expect(await settledSoon(temporalTurnControl(workflow).send(sendUnder(deadline)))).toEqual(
      err({ kind: "unreachable" }),
    );
    expect(handle.executeUpdate).not.toHaveBeenCalled();
  });

  it("leaves no unhandled rejection when a call abandoned at the deadline fails later", async () => {
    const { workflow, handle } = client();
    const { promise, reject } = Promise.withResolvers<never>();
    handle.executeUpdate.mockReturnValue(promise);
    const { timer, expire } = manualTimer();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const sent = temporalTurnControl(workflow).send(sendUnder(timer.start(20_000)));
      expire();
      expect(await settledSoon(sent)).toEqual(err({ kind: "unreachable" }));
      reject(new Error("call failed after the deadline"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("logs a failure after the deadline with the execution key, the update id and the error's name only", async () => {
    const { workflow, handle } = client();
    const { promise, reject } = Promise.withResolvers<never>();
    handle.executeUpdate.mockReturnValue(promise);
    const { timer, expire } = manualTimer();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const sent = temporalTurnControl(workflow).send(sendUnder(timer.start(20_000)));
      expire();
      expect(await settledSoon(sent)).toEqual(err({ kind: "unreachable" }));
      reject(new TypeError("a message that can carry request content"));
      await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
      expect(warn).toHaveBeenCalledWith(
        { executionKey: SEND.executionKey, updateId: SEND.updateId, errorName: "TypeError" },
        expect.any(String),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("request content");
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      warn.mockRestore();
    }
  });

  it("refuses an answer outside the contract", async () => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockResolvedValue({ kind: "superseded", by: "pause" });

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

  it("returns unreachable without a wait or a resend when the wait would pass the deadline", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValue(PHASE);
    const phaseRetry = retry();
    const { timer, advance } = manualTimer();
    const deadline = timer.start(20_000);
    advance(19_500);

    expect(await sendTurnControl({ turnControl, phaseRetry }, sendUnder(deadline))).toEqual(
      err({ kind: "unreachable" }),
    );
    expect(turnControl.send).toHaveBeenCalledOnce();
    expect(phaseRetry.wait).not.toHaveBeenCalled();
  });

  it("returns unreachable without a second wait when the budget left can't cover it", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValue(PHASE);
    const { timer, advance } = manualTimer();
    const phaseRetry: PhaseRetry = { ...PHASE_RETRIES, wait: vi.fn(async (ms) => advance(ms)) };

    expect(
      await sendTurnControl({ turnControl, phaseRetry }, sendUnder(timer.start(1_500))),
    ).toEqual(err({ kind: "unreachable" }));
    expect(turnControl.send).toHaveBeenCalledTimes(2);
    expect(phaseRetry.wait).toHaveBeenCalledOnce();
  });

  it("sends nothing more when the wait oversleeps past the deadline", async () => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(rejection("phase"));
    const { timer, advance } = manualTimer();
    const phaseRetry: PhaseRetry = {
      ...PHASE_RETRIES,
      // The process sleeps through the remaining 1.5 s and past the deadline.
      wait: vi.fn(async () => advance(2_000)),
    };

    expect(
      await sendTurnControl(
        { turnControl: temporalTurnControl(workflow), phaseRetry },
        sendUnder(timer.start(1_500)),
      ),
    ).toEqual(err({ kind: "unreachable" }));
    expect(handle.executeUpdate).toHaveBeenCalledOnce();
    expect(phaseRetry.wait).toHaveBeenCalledOnce();
  });

  it("sends nothing when the deadline passes between the port's check and the send", async () => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockReturnValue(new Promise(() => undefined));
    // The clock as read at the start, at the port's check and just before the send.
    const readings = [0, 19_999.99, 20_000];
    const timer = deadlineTimer({
      now: () => readings.shift() ?? 20_000,
      schedule: () => undefined,
    });

    expect(
      await settledSoon(temporalTurnControl(workflow).send(sendUnder(timer.start(20_000)))),
    ).toEqual(err({ kind: "unreachable" }));
    expect(handle.executeUpdate).not.toHaveBeenCalled();
  });
});

describe("deadlineTimer", () => {
  it("expires when its scheduled call fires, and stays expired", () => {
    const { timer, expire } = manualTimer();
    const deadline = timer.start(20_000);
    expect([deadline.expired(), deadline.left(), deadline.signal.aborted]).toEqual([
      false,
      20_000,
      false,
    ]);

    expire();
    expect([deadline.expired(), deadline.left(), deadline.signal.aborted]).toEqual([true, 0, true]);
  });

  it("expires when a read finds the clock past its end, before its call fires", () => {
    const { timer, advance } = manualTimer();
    const deadline = timer.start(20_000);
    advance(5_000);
    expect(deadline.left()).toBe(15_000);

    advance(15_000);
    expect(deadline.expired()).toBe(true);
    expect(deadline.signal.aborted).toBe(true);
    advance(-30_000);
    expect(deadline.expired()).toBe(true);
  });
});
