import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { pipelineGateKey } from "../../temporal/events.js";
import { fakeRunInTx } from "../../test/factories.js";
import { loadGatePrompt } from "./load-gate-prompt.js";
import type {
  PipelineRunRow,
  PipelineRunStore,
  PipelineRunWithDefinition,
  StagePosition,
} from "./store/index.js";
import { parkedAt, pipelineRunRow } from "./test-fixtures.js";
import type { Stage } from "./types.js";

const APPROVE: StagePosition = { id: "approve", index: 0 };
const gate: NonNullable<Stage["gate"]> = { timeout: "1h", onTimeout: { kind: "abort" } };
const approve: Stage = { id: "approve", kind: "gate", instructions: "Approve the plan?", gate };

function pinned(run: Partial<PipelineRunRow>, stages: Stage[]): PipelineRunWithDefinition {
  return {
    run: pipelineRunRow(run),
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
  return loadGatePrompt(
    { runInTx: fakeRunInTx, runStore },
    { runId: "run-1", gateKey: pipelineGateKey("run-1", 0, 0) },
  );
}

describe("loadGatePrompt", () => {
  it.each([0, 3])(
    "reads the gate's names and instructions while the run is parked on it, at waiter %i",
    async (waiter) => {
      expect(await load(pinned(parkedAt(APPROVE, waiter), [approve]))).toEqual({
        pipelineName: "issue-to-pr",
        stageId: "approve",
        prompt: "Approve the plan?",
      });
    },
  );

  it("reads a gate with no instructions as empty", async () => {
    const bare: Stage = { id: "approve", kind: "gate", gate };
    expect(await load(pinned(parkedAt(APPROVE, 0), [bare]))).toMatchObject({ prompt: "" });
  });

  it("is null once the run has left the gate, or parked on another", async () => {
    const later: Stage = { ...approve, id: "sign-off" };
    expect(await load(pinned({ currentStage: "approve" }, [approve]))).toBeNull();
    expect(
      await load(pinned(parkedAt({ id: "sign-off", index: 1 }, 0), [approve, later])),
    ).toBeNull();
    expect(await load(undefined)).toBeNull();
  });
});
