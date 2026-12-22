import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { TurnStore } from "../store/turns.js";
import { isSpentJob } from "./spent-job.js";
import type { FailStageRunArgs, FailStageRunVerdict } from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { LockedStageRun, StageRunStore } from "./store/stage-runs.js";

export interface FailStageRunDeps {
  runInTx: Transactor;
  stageRuns: Pick<StageRunStore, "lockStageRun" | "failStageRun">;
  turnStore: Pick<TurnStore, "getTurn" | "findTurnByExecutionKey">;
}

/**
 * `failStageRun`: fail the run for a stage that ended outside its turn, called
 * by the job or by its lane report. It ends a run nothing is opened on, and
 * one whose turn completed with its artifact owed. A held turn is its own
 * Fail's to end, a park outlives its job, and a spent job leaves the run to
 * the job its restart owes.
 */
export async function failStageRun(
  deps: FailStageRunDeps,
  args: FailStageRunArgs,
): Promise<FailStageRunVerdict> {
  return deps.runInTx(async (tx) => {
    const fail = async ({ run }: { run: LockedStageRun }): Promise<FailStageRunVerdict> => {
      if (await isSpentJob(tx, deps.turnStore, run, args.workflowId)) {
        return { kind: "left", at: "spent" };
      }
      await deps.stageRuns.failStageRun(tx, run, args.failure);
      return { kind: "failed" };
    };
    return match(stageStandingOf(await deps.stageRuns.lockStageRun(tx, args.runId), args))
      .returnType<Promise<FailStageRunVerdict>>()
      .with({ at: "none" }, fail)
      .with({ at: "ended" }, fail)
      .with({ at: "turn" }, async ({ turnId }) =>
        (await deps.turnStore.getTurn(tx, turnId))?.executionKey === args.workflowId
          ? { kind: "own_turn" }
          : { kind: "left", at: "turn" },
      )
      .with({ at: "gate" }, async () => ({ kind: "left", at: "parked" }))
      .with({ at: "over", status: "failed" }, async () => ({ kind: "already_failed" }))
      .with({ at: "over", status: "completed", run: { phase: "ended" } }, async () => ({
        kind: "already_completed",
      }))
      .with({ at: P.union("over", "elsewhere") }, async ({ run }) => ({
        kind: "stale",
        status: run.status,
      }))
      .with({ at: "unknown" }, async ({ status }) => ({ kind: "stale", status }))
      .exhaustive();
  });
}
