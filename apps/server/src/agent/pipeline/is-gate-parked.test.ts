import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import { isGateParked } from "./is-gate-parked.js";
import type { PipelineRunRow, PipelineRunStatus, PipelineRunStore } from "./store/index.js";

function run(status: PipelineRunStatus, currentStage: string, iteration: number): PipelineRunRow {
  return {
    id: "run-1",
    definitionId: "def-1",
    conversationId: "conv-1",
    status,
    currentStage,
    iteration,
    stageOutputs: {},
    failureReason: null,
    failureDetail: null,
    gateResolution: null,
    idempotencyKey: null,
    createdAt: new Date("2026-12-08T09:00:00Z"),
  };
}

function check(row: PipelineRunRow | undefined) {
  const runStore = mock<Pick<PipelineRunStore, "getRun">>();
  runStore.getRun.mockResolvedValue(row);
  return isGateParked(
    { runInTx: fakeRunInTx, runStore },
    { runId: "run-1", gateKey: "run-1:approve:0" },
  );
}

describe("isGateParked", () => {
  it("is true for a run parked on the gate", async () => {
    expect(await check(run("waiting_gate", "approve", 0))).toBe(true);
  });

  it("is false for a run parked on another gate or another iteration of it", async () => {
    expect(await check(run("waiting_gate", "sign-off", 0))).toBe(false);
    expect(await check(run("waiting_gate", "approve", 1))).toBe(false);
  });

  it("is false for a run that has left the gate", async () => {
    expect(await check(run("running", "approve", 0))).toBe(false);
    expect(await check(run("cancelled", "approve", 0))).toBe(false);
    expect(await check(run("failed", "approve", 0))).toBe(false);
  });

  it("is false for a run that doesn't exist", async () => {
    expect(await check(undefined)).toBe(false);
  });
});
