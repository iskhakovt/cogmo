import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { ParkStageVerdict } from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { PipelineRunStore, StageCursor } from "./store/index.js";
import type { StageRunStore } from "./store/stage-runs.js";

export interface ParkStageAtGateDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition" | "parkAtGate">;
  stageRuns: Pick<StageRunStore, "lockStageRun">;
}

/**
 * `parkStageAtGate`: a run in phase `none` at a gate stage → `waiting_gate`
 * at waiter 0. A run already parked there is this park, applied before.
 */
export async function parkStageAtGate(
  deps: ParkStageAtGateDeps,
  cursor: StageCursor,
): Promise<ParkStageVerdict> {
  return deps.runInTx(async (tx) => {
    const run = await deps.stageRuns.lockStageRun(tx, cursor.runId);
    return match(stageStandingOf(run, cursor))
      .returnType<Promise<ParkStageVerdict>>()
      .with({ at: "none" }, async ({ run: { status } }) => {
        const loaded = await deps.runStore.getRunWithDefinition(tx, cursor.runId);
        const stage = loaded?.definition.compiled.stages[cursor.stageIndex];
        if (stage?.kind !== "gate") return { kind: "stale", status };
        const parked = await deps.runStore.parkAtGate(tx, cursor);
        if (parked.kind !== "transitioned") {
          throw new Error(`run ${cursor.runId}: read ${parked.kind} under its lock`);
        }
        return { kind: "parked" };
      })
      .with({ at: "gate" }, async () => ({ kind: "parked" }))
      .with({ at: P.union("turn", "ending", "over", "elsewhere") }, async ({ run: moved }) => ({
        kind: "stale",
        status: moved.status,
      }))
      .with({ at: "unknown" }, async ({ status }) => ({ kind: "stale", status }))
      .exhaustive();
  });
}
