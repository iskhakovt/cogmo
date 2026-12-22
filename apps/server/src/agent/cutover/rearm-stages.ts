import { ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildPipelineStageDueEvent } from "../../temporal/events.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { PipelineRunStore } from "../pipeline/store/index.js";
import type { CutoverBounds } from "./run-cutover.js";

export interface RearmStagesDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "listRunningRuns">;
  owedEvents: Pick<OwedEventStore, "record">;
}

/**
 * The stage runner's re-arm: owes every run `running` before the cutover row
 * its cursor's `pipeline/stage.due`, which the relay publishes once the boot
 * starts it. The stage runs again from its start. The event's id is the
 * cursor's, so a re-arm run twice owes one event per run. A run whose event
 * is refused is logged and left running, for `cogmo pipeline resume`.
 * Resolves to the number of stages owed.
 */
export async function rearmStages(
  deps: RearmStagesDeps,
  bounds: CutoverBounds,
): Promise<Result<number, DispatchError>> {
  const { running, refused } = await deps.runInTx(async (tx) => {
    const runs = await deps.runStore.listRunningRuns(tx, { createdBefore: bounds.cutoverAt });
    const due = runs.map(({ id, conversationId, stageIndex, iteration }) =>
      buildPipelineStageDueEvent({ runId: id, conversationId, stageIndex, iteration }),
    );
    const outcomes = due.length > 0 ? await deps.owedEvents.record(tx, due) : [];
    return { running: runs.length, refused: refusedOf(outcomes) };
  });
  if (refused.length > 0) logger.error({ refused }, "cutover: pipeline stage events refused");
  return ok(running - refused.length);
}
