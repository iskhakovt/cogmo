import { describe, expect, it } from "vitest";
import { buildPipelineStageDueEvent, buildTurnWakeEvent } from "../../temporal/events.js";
import { createRegistry } from "../../temporal/flow/define.js";
import { runId } from "../../temporal/flow/dispatcher.js";
import type { FlowEvent, FunctionFailedData } from "../../temporal/flow/types.js";
import { expectDefined } from "../../test/assertions.js";
import { turnFunctions } from "../turn-functions.js";
import { pipelineStageFunctions } from "./stage-functions.js";

function fn(id: string) {
  return expectDefined(
    [...pipelineStageFunctions(), ...turnFunctions()].find((f) => f.id === id),
    id,
  );
}

const due = buildPipelineStageDueEvent({
  runId: "run-1",
  stageIndex: 1,
  iteration: 2,
  conversationId: "conv-1",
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

describe("pipelineStageFunctions", () => {
  it("registers beside the turn's functions, whose lanes it shares", () => {
    const registry = createRegistry([...turnFunctions(), ...pipelineStageFunctions()]);

    expect(registry.functions.slice(-2).map(({ id, workflowType }) => [id, workflowType])).toEqual([
      ["pipeline-stage-runner", "pipelineStageWorkflow"],
      ["report-stage-failure", "reportStageFailureWorkflow"],
    ]);
  });

  it("queues a stage behind its conversation's turns, its workflow id the event's", () => {
    const stage = fn("pipeline-stage-runner");
    const turn = fn("handle-message");
    const wake = buildTurnWakeEvent({
      id: "ready-1",
      data: { conversationId: "conv-1", triggerInboundId: "in-1" },
    });

    expect(stage.trigger).toBe("pipeline/stage.due");
    expect(stage.lane).toMatchObject({ scope: turn.lane?.scope, limit: 1 });
    expect(expectDefined(stage.lane?.key, "the stage's key")(due)).toBe(
      expectDefined(turn.lane?.key, "the turn's key")(wake),
    );
    expect(runId(stage, due)).toBe(`pipeline-stage-runner:${due.id}`);
  });

  it("reports only a stage's failed jobs, one at a time with the conversation's turn reports", () => {
    const report = fn("report-stage-failure");
    const where = expectDefined(report.where, "where");
    const key = expectDefined(report.lane?.key, "the lane's key");

    expect(report.trigger).toBe("flow/function.failed");
    expect(report.lane).toMatchObject({ scope: fn("report-turn-failure").lane?.scope, limit: 1 });
    expect(where(failed(due, "pipeline-stage-runner"))).toBe(true);
    expect(where(failed(due, "handle-message"))).toBe(false);
    expect(key(failed(due, "pipeline-stage-runner"))).toBe("conv-1");
  });
});
