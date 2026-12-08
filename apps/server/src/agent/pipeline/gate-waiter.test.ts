import { describe, expect, it } from "vitest";
import { type PipelineGatePendingData, pipelineGatePending } from "../../inngest/events.js";
import { reminderCount, reminderText, timeoutDecision } from "./gate-waiter.js";

function pendingEvent(onTimeout: PipelineGatePendingData["onTimeout"]) {
  return {
    name: "pipeline/gate.pending" as const,
    data: {
      runId: "run-1",
      gateKey: "run-1:plan-gate:0",
      conversationId: "conv-1",
      pipelineName: "issue-to-pr",
      stageId: "plan-gate",
      prompt: "Approve the plan?",
      timeoutMs: 3_600_000,
      onTimeout,
    },
  };
}

describe("pipeline gate waiter", () => {
  it.each([
    [{ kind: "proceed" } as const, 0, "timeout_proceed"],
    [{ kind: "abort" } as const, 0, "timeout_abort"],
    [{ kind: "remind", maxReminders: 3, finalAction: "abort" } as const, 3, "timeout_abort"],
    [{ kind: "remind", maxReminders: 1, finalAction: "proceed" } as const, 1, "timeout_proceed"],
  ])("maps %o to %i reminders then %s", (onTimeout, reminders, decision) => {
    expect(reminderCount(onTimeout)).toBe(reminders);
    expect(timeoutDecision(onTimeout)).toBe(decision);
  });

  it("names the reminder's position, the pipeline and the stage", () => {
    const gate = pendingEvent({ kind: "remind", maxReminders: 2, finalAction: "abort" }).data;
    expect(reminderText(gate, 2, 2)).toBe(
      '⏳ Reminder 2 of 2: pipeline "issue-to-pr" is waiting for your decision at stage "plan-gate".',
    );
  });

  it("rejects a pending gate asking for more reminders than a definition may declare", () => {
    const data = pendingEvent({ kind: "remind", maxReminders: 11, finalAction: "abort" }).data;
    expect(pipelineGatePending.schema.safeParse(data).success).toBe(false);
    const withinBound = pendingEvent({ kind: "remind", maxReminders: 10, finalAction: "abort" });
    expect(pipelineGatePending.schema.safeParse(withinBound.data).success).toBe(true);
  });

  it("rejects a pending gate whose pipeline name or stage id exceeds a definition's 64-character slug", () => {
    const base = pendingEvent({ kind: "abort" }).data;
    expect(
      pipelineGatePending.schema.safeParse({ ...base, pipelineName: "p".repeat(65) }).success,
    ).toBe(false);
    expect(pipelineGatePending.schema.safeParse({ ...base, stageId: "s".repeat(65) }).success).toBe(
      false,
    );
    expect(
      pipelineGatePending.schema.safeParse({
        ...base,
        pipelineName: "p".repeat(64),
        stageId: "s".repeat(64),
      }).success,
    ).toBe(true);
  });
});
