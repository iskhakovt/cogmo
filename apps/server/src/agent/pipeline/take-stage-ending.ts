import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import {
  stageOwner,
  type TakeStageEndingArgs,
  type TakeStageEndingVerdict,
} from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { StageRunStore } from "./store/stage-runs.js";

export interface TakeStageEndingDeps {
  runInTx: Transactor;
  stageRuns: Pick<StageRunStore, "lockStageRun" | "setEndingOwner">;
}

/**
 * `takeStageEnding`: a compare-and-set of an ending's owner, from the one
 * `loadStageRun` read to the job. An ending under any other owner is another
 * job's, so an attempt released late takes nothing back.
 */
export async function takeStageEnding(
  deps: TakeStageEndingDeps,
  args: TakeStageEndingArgs,
): Promise<TakeStageEndingVerdict> {
  const own = stageOwner(args.job);
  return deps.runInTx(async (tx) =>
    match(stageStandingOf(await deps.stageRuns.lockStageRun(tx, args.runId), args))
      .returnType<Promise<TakeStageEndingVerdict>>()
      .with({ at: "ending", owner: P.when((owner) => owner === own) }, async () => ({
        kind: "taken",
      }))
      .with({ at: "ending", owner: P.when((owner) => owner === args.from) }, async ({ run }) => {
        await deps.stageRuns.setEndingOwner(tx, run, own);
        return { kind: "taken" };
      })
      .with(
        { at: P.union("none", "turn", "ending", "gate", "over", "elsewhere") },
        async ({ run }) => ({ kind: "stale", status: run.status }),
      )
      .with({ at: "unknown" }, async ({ status }) => ({ kind: "stale", status }))
      .exhaustive(),
  );
}
