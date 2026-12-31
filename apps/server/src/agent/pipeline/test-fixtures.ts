/**
 * Shared pipeline test fixtures. `validPipelineDefinition()` returns a
 * fresh deep copy per call so tests can mutate freely — it models the
 * canonical coding flow: gather context → plan gate → implement, with a
 * review loop on the last stage.
 */

import type { Transactor } from "../../db/index.js";
import type { StageTool } from "./stage-tool-list.js";
import type { PipelineRunRow, PipelineRunStore, StagePosition } from "./store/index.js";
import type { PipelineDefinition } from "./types.js";

export const FIXTURE_TOOLS: ReadonlyArray<StageTool> = [
  { name: "memory_recall", source: "cogmo" },
  { name: "web_search", source: "cogmo" },
  { name: "delegate_coding", source: "cogmo" },
  { name: "read_file", source: "cogmo" },
];

/** {@link validPipelineDefinition}'s stages, by position. */
export const GATHER: StagePosition = { id: "gather-context", index: 0 };
export const PLAN_GATE: StagePosition = { id: "plan-gate", index: 1 };
export const IMPLEMENT: StagePosition = { id: "implement", index: 2 };

/** {@link twoGateDefinition}'s second gate, right after `PLAN_GATE`. */
export const SHIP_GATE: StagePosition = { id: "ship-gate", index: 2 };

/** A `running` run on its first stage, for tests that mock the store. */
export function pipelineRunRow(overrides: Partial<PipelineRunRow> = {}): PipelineRunRow {
  return {
    id: "run-1",
    definitionId: "def-1",
    conversationId: "conv-1",
    status: "running",
    currentStage: GATHER.id,
    stageIndex: GATHER.index,
    iteration: 0,
    originTurnId: null,
    stagePhase: "none",
    stageCheckpoint: null,
    stageOutputs: {},
    failureReason: null,
    failureDetail: null,
    gateResolution: null,
    idempotencyKey: null,
    createdAt: new Date("2026-12-08T09:00:00Z"),
    ...overrides,
  };
}

/** What a run parked at a gate carries beside its cursor. */
export function parkedAt(
  stage: StagePosition,
  waiter: number,
): Pick<
  PipelineRunRow,
  "status" | "currentStage" | "stageIndex" | "stagePhase" | "stageCheckpoint"
> {
  return {
    status: "waiting_gate",
    currentStage: stage.id,
    stageIndex: stage.index,
    stagePhase: "gate",
    stageCheckpoint: { kind: "gate", stageIndex: stage.index, iteration: 0, waiter },
  };
}

export function validPipelineDefinition(): PipelineDefinition {
  return structuredClone(BASE);
}

/** {@link validPipelineDefinition} with a second gate, `SHIP_GATE`, in place of its last stage. */
export function twoGateDefinition(): PipelineDefinition {
  const definition = validPipelineDefinition();
  definition.stages[SHIP_GATE.index] = {
    id: SHIP_GATE.id,
    kind: "gate",
    instructions: "Get approval to ship.",
    gate: { timeout: "1d", onTimeout: { kind: "abort" } },
  };
  return definition;
}

/** Approves a run of {@link twoGateDefinition} at `PLAN_GATE` and parks it at `SHIP_GATE`. */
export async function passToShipGate(
  runInTx: Transactor,
  runStore: PipelineRunStore,
  runId: string,
): Promise<void> {
  await runInTx(async (tx) => {
    await runStore.claimGate(tx, runId, { gateKey: `${runId}:1:0`, resolverRunId: "r-1" });
    await runStore.advanceStage(tx, { runId, from: PLAN_GATE, output: null, to: SHIP_GATE });
    await runStore.parkAtGate(tx, { runId, stageIndex: SHIP_GATE.index, iteration: 0 });
  });
}

const BASE: PipelineDefinition = {
  name: "issue-to-pr",
  trigger: { kind: "command", phrase: "start the issue pipeline" },
  stages: [
    {
      id: "gather-context",
      kind: "agentic",
      instructions: "Chat with the user until you understand the issue scope.",
      tools: ["memory_recall", "web_search"],
      output: { kind: "text" },
    },
    {
      id: "plan-gate",
      kind: "gate",
      instructions: "Present the plan and get approval.",
      gate: {
        timeout: "3d",
        onTimeout: { kind: "remind", maxReminders: 3, finalAction: "abort" },
      },
    },
    {
      id: "implement",
      kind: "agentic",
      instructions: "Implement the plan via coding delegation.",
      tools: ["delegate_coding"],
      loop: {
        backTo: "plan-gate",
        until: "the user is satisfied with the result",
        maxIterations: 5,
      },
    },
  ],
};
