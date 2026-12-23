import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { LoadStageRunVerdict } from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { PipelineRunStore, StageCursor } from "./store/index.js";
import type { StageRunStore } from "./store/stage-runs.js";

export interface LoadStageRunDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  stageRuns: Pick<StageRunStore, "readStageRun">;
}

/**
 * `loadStageRun` (design/stage-workflow.md → Activities): what is left to do
 * at the cursor. It writes nothing.
 */
export async function loadStageRun(
  deps: LoadStageRunDeps,
  cursor: StageCursor,
): Promise<LoadStageRunVerdict> {
  const { state, loaded } = await deps.runInTx(async (tx) => ({
    state: await deps.stageRuns.readStageRun(tx, cursor.runId),
    loaded: await deps.runStore.getRunWithDefinition(tx, cursor.runId),
  }));
  return match(stageStandingOf(state, cursor))
    .returnType<LoadStageRunVerdict>()
    .with({ at: P.union("none", "turn") }, () => {
      const originTurnId = loaded?.run.originTurnId ?? null;
      return match(loaded?.definition.compiled.stages[cursor.stageIndex]?.kind)
        .returnType<LoadStageRunVerdict>()
        .with("agentic", () => ({ kind: "agentic", originTurnId }))
        .with("gate", () => ({ kind: "gate", originTurnId }))
        .with("wait", () => ({ kind: "invalid", reason: "unsupported_stage" }))
        .with(undefined, () => ({ kind: "invalid", reason: "unknown_stage" }))
        .exhaustive();
    })
    .with({ at: "ended" }, () => ({ kind: "ended" }))
    .with({ at: "over", status: "failed" }, () => ({ kind: "failed" }))
    .with({ at: P.union("gate", "over", "elsewhere") }, ({ run }) => ({
      kind: "stale",
      status: run.status,
    }))
    .with({ at: "unknown" }, ({ status }) => ({ kind: "stale", status }))
    .exhaustive();
}
