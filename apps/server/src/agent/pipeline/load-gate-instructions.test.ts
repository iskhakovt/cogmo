import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import { loadGateInstructions } from "./load-gate-instructions.js";
import type { PipelineRunStore, PipelineRunWithDefinition } from "./store/index.js";
import type { Stage } from "./types.js";

const gate: NonNullable<Stage["gate"]> = { timeout: "1h", onTimeout: { kind: "abort" } };

function pinned(stages: Stage[]): PipelineRunWithDefinition {
  return {
    run: {
      id: "run-1",
      definitionId: "def-1",
      conversationId: "conv-1",
      status: "waiting_gate",
      currentStage: "approve",
      iteration: 0,
      stageOutputs: {},
      failureReason: null,
      failureDetail: null,
      gateResolution: null,
      idempotencyKey: null,
      createdAt: new Date("2026-12-08T09:00:00Z"),
    },
    definition: {
      id: "def-1",
      userId: "user-1",
      name: "issue-to-pr",
      version: 1,
      sourceText: "source",
      compiled: { name: "issue-to-pr", trigger: { kind: "command", phrase: "go" }, stages },
      active: true,
      createdAt: new Date("2026-12-08T08:00:00Z"),
    },
  };
}

function load(loaded: PipelineRunWithDefinition | undefined) {
  const runStore = mock<Pick<PipelineRunStore, "getRunWithDefinition">>();
  runStore.getRunWithDefinition.mockResolvedValue(loaded);
  return loadGateInstructions(
    { runInTx: fakeRunInTx, runStore },
    { runId: "run-1", stageId: "approve" },
  );
}

describe("loadGateInstructions", () => {
  it("reads the stage's instructions from the run's pinned definition", async () => {
    expect(
      await load(
        pinned([{ id: "approve", kind: "gate", instructions: "Approve the plan?", gate }]),
      ),
    ).toBe("Approve the plan?");
  });

  it("reads a gate with no instructions as empty", async () => {
    expect(await load(pinned([{ id: "approve", kind: "gate", gate }]))).toBe("");
  });

  it("is null when the stage or the run is gone", async () => {
    expect(await load(pinned([{ id: "sign-off", kind: "gate", gate }]))).toBeNull();
    expect(await load(undefined)).toBeNull();
  });
});
