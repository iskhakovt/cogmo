import { ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildPipelineStageHandoverEvent } from "../../temporal/events.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import { refusedOf } from "../../temporal/store/index.js";
import { type RestartStageDeps, restartStage } from "../pipeline/restart-stage.js";
import { stageStandingOf } from "../pipeline/stage-standing.js";
import type { PipelineRunStore } from "../pipeline/store/index.js";
import type { StageRunState, StageRunStore } from "../pipeline/store/stage-runs.js";
import type { Handover } from "./handover.js";
import { type OweAgainStore, oweAgain } from "./owe-again.js";
import { reportRefused } from "./report-refused.js";

export interface RearmStagesDeps extends RestartStageDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "listRunningRuns">;
  stageRuns: RestartStageDeps["stageRuns"] & Pick<StageRunStore, "readStageRun">;
  owedEvents: OweAgainStore;
}

/**
 * The stages' re-arm (design/temporal-rebuild.md → Stages): every `running`
 * run is owed `pipeline/stage.due` for its cursor, under an id of this
 * handover's, so its job opens a turn of its own. A stage whose turn is held
 * is restarted first, in the same transaction; one whose turn completed is
 * finished by the job. A second pass finds no held turn and records the same
 * ids. Resolves to the number of stages owed.
 */
export async function rearmStages(
  deps: RearmStagesDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const running = await deps.runInTx((tx) =>
    deps.runStore.listRunningRuns(tx, { createdBefore: handover.createdAt }),
  );
  let rearmed = 0;
  for (const { id: runId } of running) {
    const owed = await deps.runInTx((tx) => rearmStage(tx, deps, runId, handover.id));
    const refused = refusedOf(owed.outcomes);
    reportRefused("pipeline-stage-runner", refused);
    if (owed.stageDueId === null) continue;
    if (!refused.some(({ eventId }) => eventId === owed.stageDueId)) rearmed++;
  }
  return ok(rearmed);
}

interface OwedStage {
  /** The stage's event; null for a run that is owed none. */
  stageDueId: string | null;
  outcomes: Awaited<ReturnType<typeof oweAgain>>;
}

async function rearmStage(
  tx: Transaction,
  deps: RearmStagesDeps,
  runId: string,
  handoverId: string,
): Promise<OwedStage> {
  const found = await deps.stageRuns.readStageRun(tx, runId);
  const nothing: OwedStage = { stageDueId: null, outcomes: [] };
  if (found === undefined) return nothing;
  const owe = async (
    { conversationId, stageIndex, iteration }: StageRunState,
    settlement: ReadonlyArray<OwedEvent>,
  ): Promise<OwedStage> => {
    const cursor = { runId, conversationId, stageIndex, iteration };
    const due = buildPipelineStageHandoverEvent({ ...cursor, handoverId });
    return {
      stageDueId: due.id,
      outcomes: await oweAgain(tx, deps.owedEvents, [...settlement, due]),
    };
  };
  return (
    match(stageStandingOf(found, found))
      .returnType<Promise<OwedStage>>()
      .with({ at: P.union("none", "ended") }, ({ run }) => owe(run, []))
      .with({ at: "turn" }, async ({ run, turnId }) =>
        match(await restartStage(tx, deps, run, turnId))
          .returnType<Promise<OwedStage>>()
          .with({ kind: "restarted" }, ({ settlement }) => owe(run, settlement))
          .with({ kind: "left" }, async ({ turnStatus }) => {
            logger.error(
              { runId, turnId, turnStatus },
              "cutover: run names a turn that isn't held",
            );
            return nothing;
          })
          .exhaustive(),
      )
      // Moved since the list was read.
      .with({ at: P.union("gate", "over", "elsewhere", "unknown") }, async () => nothing)
      .exhaustive()
  );
}
