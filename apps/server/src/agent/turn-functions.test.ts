import { describe, expect, it } from "vitest";
import {
  buildInboundArrivedEvent,
  buildTurnResumeRequestedEvent,
  buildTurnWakeEvent,
} from "../temporal/events.js";
import { createRegistry } from "../temporal/flow/define.js";
import { runId } from "../temporal/flow/dispatcher.js";
import type { FlowEvent, FunctionFailedData } from "../temporal/flow/types.js";
import { expectDefined } from "../test/assertions.js";
import { turnFunctions } from "./turn-functions.js";

function fn(id: string) {
  return expectDefined(
    turnFunctions().find((f) => f.id === id),
    id,
  );
}

const wake = buildTurnWakeEvent({
  id: "ready-1",
  data: { conversationId: "conv-1", triggerInboundId: "in-1" },
});

function failed(event: FlowEvent, functionId: string): FlowEvent {
  const data: FunctionFailedData = {
    functionId,
    jobId: `${functionId}:job-1`,
    event,
    reason: "failed",
    failure: null,
  };
  return { name: "flow/function.failed", id: "failed:job-1", data };
}

describe("turnFunctions", () => {
  it("registers together, with the turn's workflow types", () => {
    const registry = createRegistry(turnFunctions());

    expect(registry.functions.map(({ id, workflowType }) => [id, workflowType])).toEqual([
      ["route-wake", "routeWakeWorkflow"],
      ["handle-message", "turnWorkflow"],
      ["report-turn-failure", "reportTurnFailureWorkflow"],
      ["resume-paused-turn", "resumePausedTurnWorkflow"],
      ["turn-reconcile", "turnReconcileWorkflow"],
      ["turn-retention", "turnRetentionWorkflow"],
    ]);
  });

  it("routes every inbound/ready, unlaned", () => {
    expect(fn("route-wake")).toMatchObject({ trigger: "inbound/ready", lane: null, where: null });
  });

  it("runs one turn at a time per conversation, its workflow id the turn/wake's", () => {
    const turn = fn("handle-message");

    expect(turn).toMatchObject({
      trigger: "turn/wake",
      lane: { scope: "conversation-turn", limit: 1 },
    });
    expect(expectDefined(turn.lane?.key, "the lane's key")(wake)).toBe("conv-1");
    expect(runId(turn, wake)).toBe("handle-message:turn-wake-ready-1");
  });

  it("reports only a turn's failed jobs, one at a time per conversation", () => {
    const report = fn("report-turn-failure");
    const where = expectDefined(report.where, "where");
    const key = expectDefined(report.lane?.key, "the lane's key");
    const other = buildInboundArrivedEvent({ conversationId: "conv-1", inboundMessageId: "in-1" });

    expect(report).toMatchObject({
      trigger: "flow/function.failed",
      lane: { scope: "turn-report", limit: 1 },
    });
    expect(where(failed(wake, "handle-message"))).toBe(true);
    expect(where(failed(wake, "route-wake"))).toBe(false);
    expect(key(failed(wake, "handle-message"))).toBe("conv-1");
    expect(key(failed(other, "handle-message"))).toBe("handle-message:job-1");
  });

  it("sends every /repair resume request, unlaned, its workflow id the request's", () => {
    const resume = fn("resume-paused-turn");
    const request = buildTurnResumeRequestedEvent({
      conversationId: "conv-1",
      turnId: "turn-1",
      generation: 2,
    });

    expect(resume).toMatchObject({ trigger: "turn/resume.requested", lane: null, where: null });
    expect(runId(resume, request)).toBe("resume-paused-turn:turn-resume-turn-1-2");
  });

  it("reconciles on a five-minute Schedule", () => {
    expect(fn("turn-reconcile")).toMatchObject({
      trigger: null,
      cron: { schedule: "*/5 * * * *", paused: false },
    });
  });

  it("sweeps retention on an hourly Schedule", () => {
    expect(fn("turn-retention")).toMatchObject({
      trigger: null,
      cron: { schedule: "23 * * * *", paused: false },
    });
  });
});
