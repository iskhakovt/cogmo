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
import { TURN_CONTROL_REJECTIONS } from "../handle-message/turn-control.js";
import {
  type DeadlineTimer,
  PHASE_RETRIES,
  type PhaseRetry,
  sendTurnControl,
  type TurnControlPort,
  type TurnControlSend,
  type TurnControlSent,
  temporalTurnControl,
} from "./send-turn-control.js";

const DEADLINE = new Date("2026-12-21T12:00:20.000Z");

/** Twenty seconds before the deadline: when the request started. */
const STARTED = DEADLINE.getTime() - 20_000;

const SEND: TurnControlSend = {
  executionKey: "handle-message:turn-wake-1",
  updateId: "update-1",
  request: { action: "resume_now", generation: 2 },
  deadline: DEADLINE,
};

/** A timer at the request's start whose deadline never fires within a test. */
const IDLE: DeadlineTimer = { now: () => STARTED, sleep: () => new Promise(() => undefined) };

/** A timer at `now` whose sleep ends at once: the deadline fires as soon as it is set. */
function firing(now: number) {
  const sleep = vi.fn(async (_ms: number, _signal: AbortSignal) => undefined);
  const timer: DeadlineTimer = { now: () => now, sleep };
  return { timer, sleep };
}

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
  ])("returns the answer %j of the update sent to the execution key", async (answer) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockResolvedValue(answer);

    expect(await temporalTurnControl(workflow, IDLE).send(SEND)).toEqual(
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

    await temporalTurnControl(workflow, IDLE).send(SEND);
    expect(workflow.withDeadline).toHaveBeenCalledExactlyOnceWith(DEADLINE, expect.any(Function));
    expect(handle.executeUpdate).toHaveBeenCalledOnce();
  });

  it.each(TURN_CONTROL_REJECTIONS)("returns the validator's %s rejection", async (reason) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(rejection(reason));

    expect(await temporalTurnControl(workflow, IDLE).send(SEND)).toEqual(
      ok({ kind: "rejected", reason }),
    );
  });

  it("reads a closed or unknown workflow as not_running", async () => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(
      new WorkflowNotFoundError("", SEND.executionKey, undefined),
    );

    expect(await temporalTurnControl(workflow, IDLE).send(SEND)).toEqual(
      ok({ kind: "not_running" }),
    );
  });

  it.each([
    ["the deadline", new WorkflowUpdateRPCTimeoutOrCancelledError("timeout")],
    ["a server it can't reach", grpcFailure(UNAVAILABLE)],
    ["a server refusing for its rate limit or update capacity", grpcFailure(RESOURCE_EXHAUSTED)],
  ])("returns unreachable for %s", async (_label, error) => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(error);

    expect(await temporalTurnControl(workflow, IDLE).send(SEND)).toEqual(
      err({ kind: "unreachable" }),
    );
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

    await expect(temporalTurnControl(workflow, IDLE).send(SEND)).rejects.toBe(error);
  });

  it("ends a call that never settles unreachable at the deadline, its timer set to the time left", async () => {
    const { workflow, handle } = client();
    // The connection retries a failing call and then blocks: the call never settles.
    handle.executeUpdate.mockReturnValue(new Promise(() => undefined));
    const { timer, sleep } = firing(STARTED + 8_000);

    expect(await settledSoon(temporalTurnControl(workflow, timer).send(SEND))).toEqual(
      err({ kind: "unreachable" }),
    );
    expect(sleep).toHaveBeenCalledExactlyOnceWith(12_000, expect.any(AbortSignal));
  });

  it("sends nothing once the deadline has passed", async () => {
    const { workflow, handle } = client();
    const { timer } = firing(DEADLINE.getTime());

    expect(await settledSoon(temporalTurnControl(workflow, timer).send(SEND))).toEqual(
      err({ kind: "unreachable" }),
    );
    expect(handle.executeUpdate).not.toHaveBeenCalled();
  });

  it("leaves no unhandled rejection when a call abandoned at the deadline fails later", async () => {
    const { workflow, handle } = client();
    const { promise, reject } = Promise.withResolvers<never>();
    handle.executeUpdate.mockReturnValue(promise);
    const { timer } = firing(STARTED);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      expect(await settledSoon(temporalTurnControl(workflow, timer).send(SEND))).toEqual(
        err({ kind: "unreachable" }),
      );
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
    const { timer } = firing(STARTED);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      expect(await settledSoon(temporalTurnControl(workflow, timer).send(SEND))).toEqual(
        err({ kind: "unreachable" }),
      );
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
    handle.executeUpdate.mockResolvedValue({ kind: "superseded", by: "interrupt" });

    await expect(temporalTurnControl(workflow, IDLE).send(SEND)).rejects.toThrow();
  });
});

describe("sendTurnControl", () => {
  const PHASE = ok<TurnControlSent>({ kind: "rejected", reason: "phase" });
  const RESUMED = ok<TurnControlSent>({ kind: "answered", answer: { kind: "resumed" } });

  function retry(): PhaseRetry {
    return { ...PHASE_RETRIES, wait: vi.fn(async () => undefined) };
  }

  /** A clock at the request's start. */
  const now = () => STARTED;

  it("resends a phase rejection under the same update id and deadline, a second apart", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValueOnce(PHASE).mockResolvedValueOnce(RESUMED);
    const phaseRetry = retry();

    expect(await sendTurnControl({ turnControl, phaseRetry, now }, SEND)).toEqual(RESUMED);
    expect(turnControl.send.mock.calls).toEqual([[SEND], [SEND]]);
    expect(phaseRetry.wait).toHaveBeenCalledExactlyOnceWith(1_000);
  });

  it("returns the phase rejection after three retries", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValue(PHASE);
    const phaseRetry = retry();

    expect(await sendTurnControl({ turnControl, phaseRetry, now }, SEND)).toEqual(PHASE);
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

    expect(await sendTurnControl({ turnControl, phaseRetry, now }, SEND)).toEqual(sent);
    expect(turnControl.send).toHaveBeenCalledTimes(1);
    expect(phaseRetry.wait).not.toHaveBeenCalled();
  });

  it("returns unreachable on a resend after a phase rejection", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send
      .mockResolvedValueOnce(PHASE)
      .mockResolvedValueOnce(err({ kind: "unreachable" }));

    expect(await sendTurnControl({ turnControl, phaseRetry: retry(), now }, SEND)).toEqual(
      err({ kind: "unreachable" }),
    );
    expect(turnControl.send).toHaveBeenCalledTimes(2);
  });

  it("returns unreachable without a wait or a resend when the wait would pass the deadline", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValue(PHASE);
    const phaseRetry = retry();

    expect(
      await sendTurnControl({ turnControl, phaseRetry, now: () => DEADLINE.getTime() - 500 }, SEND),
    ).toEqual(err({ kind: "unreachable" }));
    expect(turnControl.send).toHaveBeenCalledOnce();
    expect(phaseRetry.wait).not.toHaveBeenCalled();
  });

  it("returns unreachable without a second wait when the budget left can't cover it", async () => {
    const turnControl = mock<TurnControlPort>();
    turnControl.send.mockResolvedValue(PHASE);
    let clock = DEADLINE.getTime() - 1_500;
    const phaseRetry: PhaseRetry = {
      ...PHASE_RETRIES,
      wait: vi.fn(async (ms: number) => {
        clock += ms;
      }),
    };

    expect(await sendTurnControl({ turnControl, phaseRetry, now: () => clock }, SEND)).toEqual(
      err({ kind: "unreachable" }),
    );
    expect(turnControl.send).toHaveBeenCalledTimes(2);
    expect(phaseRetry.wait).toHaveBeenCalledOnce();
  });

  it("sends nothing more when the wait oversleeps past the deadline", async () => {
    const { workflow, handle } = client();
    handle.executeUpdate.mockRejectedValue(rejection("phase"));
    let clock = DEADLINE.getTime() - 1_500;
    const timer: DeadlineTimer = { now: () => clock, sleep: () => new Promise(() => undefined) };
    const phaseRetry: PhaseRetry = {
      ...PHASE_RETRIES,
      // The process sleeps through the remaining 1.5 s and past the deadline.
      wait: vi.fn(async () => {
        clock += 2_000;
      }),
    };

    expect(
      await sendTurnControl(
        { turnControl: temporalTurnControl(workflow, timer), phaseRetry, now: () => clock },
        SEND,
      ),
    ).toEqual(err({ kind: "unreachable" }));
    expect(handle.executeUpdate).toHaveBeenCalledOnce();
    expect(phaseRetry.wait).toHaveBeenCalledOnce();
  });
});
