import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { type FailStageRunArgs, type FailStageRunVerdict, stageOwner } from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { LockedStageRun, StageRunStore } from "./store/stage-runs.js";

export interface FailStageRunDeps {
  runInTx: Transactor;
  stageRuns: Pick<StageRunStore, "lockStageRun" | "failStageRun">;
}

/**
 * `failStageRun`: fail the run for a stage that ended outside its turn, called
 * by the job or by its lane report. It ends a run nothing is opened on, the
 * job's own ending, and the ending the job started taking over. A held turn
 * is its own Fail's to end, a park outlives its job, and another job's phase
 * is left to it.
 */
export async function failStageRun(
  deps: FailStageRunDeps,
  args: FailStageRunArgs,
): Promise<FailStageRunVerdict> {
  const own = args.job === null ? null : stageOwner(args.job);
  const isOwn = (owner: string | null): boolean => own !== null && owner === own;
  const mayEnd = (owner: string): boolean => isOwn(owner) || owner === args.replacing;
  return deps.runInTx(async (tx) => {
    const fail = async ({ run }: { run: LockedStageRun }): Promise<FailStageRunVerdict> => {
      await deps.stageRuns.failStageRun(tx, run, args.failure);
      return { kind: "failed" };
    };
    return match(stageStandingOf(await deps.stageRuns.lockStageRun(tx, args.runId), args))
      .returnType<Promise<FailStageRunVerdict>>()
      .with({ at: "none" }, fail)
      .with({ at: "ending", owner: P.when(mayEnd) }, fail)
      .with({ at: "ending" }, async () => ({ kind: "left", at: "ending" }))
      .with({ at: "turn", owner: P.when(isOwn) }, async () => ({ kind: "own_turn" }))
      .with({ at: "turn" }, async () => ({ kind: "left", at: "turn" }))
      .with({ at: "gate" }, async () => ({ kind: "left", at: "parked" }))
      .with({ at: "over", status: "failed" }, async () => ({ kind: "already_failed" }))
      .with(
        { at: "over", status: "completed", run: { phase: "extracted", owner: P.when(isOwn) } },
        async () => ({ kind: "already_completed" }),
      )
      .with({ at: P.union("over", "elsewhere") }, async ({ run }) => ({
        kind: "stale",
        status: run.status,
      }))
      .with({ at: "unknown" }, async ({ status }) => ({ kind: "stale", status }))
      .exhaustive();
  });
}
