import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import { describePipelineRunFailure } from "./run-failure.js";
import type { NotifyStageRunArgs } from "./stage-activities.js";
import type { PipelineRunStore, PipelineRunWithDefinition } from "./store/index.js";

export interface NotifyStageRunDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation">;
}

/**
 * `notifyStageRun`: tell the run's conversation how the run ended, from the
 * run's rows, so neither the pipeline's name nor the stage's reaches history.
 */
export async function notifyStageRun(
  deps: NotifyStageRunDeps,
  { runId, notice }: NotifyStageRunArgs,
): Promise<void> {
  const loaded = await deps.runInTx((tx) => deps.runStore.getRunWithDefinition(tx, runId));
  const text = loaded === undefined ? null : noticeText(loaded, notice);
  if (loaded === undefined || text === null) {
    logger.warn(
      { runId, notice, status: loaded?.run.status ?? null },
      "pipeline stage: no such ending to announce",
    );
    return;
  }
  await deps.deliveryRouter.notifyConversation(loaded.run.conversationId, text);
}

function noticeText(
  { run, definition }: PipelineRunWithDefinition,
  notice: NotifyStageRunArgs["notice"],
): string | null {
  return match(notice)
    .with("completed", () => `✅ Pipeline "${definition.name}" completed.`)
    .with("failed", () =>
      match(run.failureReason)
        .returnType<string | null>()
        // No failure to announce: the run is not `failed`.
        .with(null, "cancelled_by_user", "gate_timeout", () => null)
        .otherwise((reason) => {
          const why = describePipelineRunFailure({ reason, detail: run.failureDetail });
          return `❌ Pipeline "${definition.name}" failed at stage "${run.currentStage}": ${why}`;
        }),
    )
    .exhaustive();
}
