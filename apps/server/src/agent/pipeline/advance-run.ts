import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { type AdvanceRunVerdict, type StageJobArgs, stageOwner } from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { PipelineRunStore } from "./store/index.js";
import type { StageRunStore } from "./store/stage-runs.js";

export interface AdvanceRunDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  stageRuns: Pick<StageRunStore, "lockStageRun" | "advanceRun">;
}

/**
 * `advanceRun`: the job's extracted artifact recorded under its stage, and the
 * run at the next stage in phase `none`, or `completed` after the last. A run
 * at another cursor reads `advanced`: a cursor leaves an ended stage only by
 * its advance.
 */
export async function advanceRun(
  deps: AdvanceRunDeps,
  args: StageJobArgs,
): Promise<AdvanceRunVerdict> {
  const own = stageOwner(args.job);
  const isOwn = (owner: string | null): boolean => owner === own;
  return deps.runInTx(async (tx) =>
    match(stageStandingOf(await deps.stageRuns.lockStageRun(tx, args.runId), args))
      .returnType<Promise<AdvanceRunVerdict>>()
      .with({ at: "ending", phase: "extracted", owner: P.when(isOwn) }, async ({ run }) => {
        const loaded = await deps.runStore.getRunWithDefinition(tx, args.runId);
        if (loaded === undefined) throw new Error(`run ${args.runId}: gone under its lock`);
        const stageIndex = args.stageIndex + 1;
        const next = loaded.definition.compiled.stages[stageIndex];
        await deps.stageRuns.advanceRun(
          tx,
          run,
          next === undefined ? null : { stageId: next.id, stageIndex, iteration: args.iteration },
        );
        return { kind: next === undefined ? "completed" : "advanced" };
      })
      .with(
        { at: "over", status: "completed", run: { phase: "extracted", owner: P.when(isOwn) } },
        async () => ({ kind: "completed" }),
      )
      .with({ at: "elsewhere" }, async () => ({ kind: "advanced" }))
      .with({ at: P.union("none", "turn", "ending", "gate", "over") }, async ({ run }) => ({
        kind: "stale",
        status: run.status,
      }))
      .with({ at: "unknown" }, async ({ status }) => ({ kind: "stale", status }))
      .exhaustive(),
  );
}
