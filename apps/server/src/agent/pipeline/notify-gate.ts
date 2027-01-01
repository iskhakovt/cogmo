/**
 * What a run's conversation hears about its gate. The gate's workflows name a
 * notice by kind; the text, with the pipeline's and the stages' names, is
 * built here from the run's rows, so none of it reaches workflow history.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { parsePipelineGateKey } from "../../temporal/events.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import type { PipelineRunStore } from "./store/index.js";

export type GateNotice =
  /** The `index`-th of `total` nudges, 1-based. */
  | { kind: "reminder"; index: number; total: number }
  /** A timeout advanced the run to the stage after the gate. */
  | { kind: "timeout_proceeding" }
  | { kind: "completed"; timedOut: boolean }
  | { kind: "cancelled"; timedOut: boolean }
  /** A tap that lost to another resolution. */
  | { kind: "too_late" }
  /** A tap on a run that has failed. */
  | { kind: "run_stopped" }
  /** A tap that couldn't be applied; the gate is still open. */
  | { kind: "tap_failed" }
  /** A timeout that couldn't be applied; the run has failed. */
  | { kind: "timeout_failed" };

export interface NotifyGateArgs {
  runId: string;
  gateKey: string;
  notice: GateNotice;
}

export interface NotifyGateDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation" | "historyChanged">;
}

/** The names a notice may use: the pipeline's, the gate's stage and the one after it. */
export interface GateNoticeNames {
  pipelineName: string;
  stageId: string;
  /** Empty when the gate is the last stage. */
  nextStageId: string;
}

export function gateNoticeText(notice: GateNotice, names: GateNoticeNames): string {
  const pipeline = `pipeline "${names.pipelineName}"`;
  return match(notice)
    .with(
      { kind: "reminder" },
      ({ index, total }) =>
        `⏳ Reminder ${index} of ${total}: ${pipeline} is waiting for your decision at stage "${names.stageId}".`,
    )
    .with(
      { kind: "timeout_proceeding" },
      () => `⏱ Checkpoint timed out — ${pipeline} is proceeding to "${names.nextStageId}".`,
    )
    .with({ kind: "completed" }, ({ timedOut }) =>
      timedOut
        ? `⏱ Checkpoint timed out — ${pipeline} completed.`
        : `✅ Pipeline "${names.pipelineName}" completed.`,
    )
    .with({ kind: "cancelled" }, ({ timedOut }) =>
      timedOut
        ? `⏱ Checkpoint timed out — ${pipeline} was cancelled.`
        : `❌ Pipeline "${names.pipelineName}" cancelled.`,
    )
    .with(
      { kind: "too_late" },
      () =>
        "⌛ That decision arrived after the checkpoint had already been resolved, so it was not applied.",
    )
    .with(
      { kind: "run_stopped" },
      () => "⌛ That decision wasn't applied: the pipeline run has already stopped.",
    )
    .with(
      { kind: "tap_failed" },
      () =>
        "⚠️ Your decision at this checkpoint couldn't be applied. The checkpoint is still open and will resolve on its timeout.",
    )
    .with(
      { kind: "timeout_failed" },
      () => "❌ A pipeline checkpoint's timeout couldn't be applied, so the run has stopped.",
    )
    .exhaustive();
}

/** `key` is the notice's own: a repeat under it sends nothing. */
export async function notifyGate(
  deps: NotifyGateDeps,
  args: NotifyGateArgs,
  key: string,
): Promise<void> {
  const loaded = await deps.runInTx((tx) => deps.runStore.getRunWithDefinition(tx, args.runId));
  if (!loaded) {
    logger.warn(
      { runId: args.runId, gateKey: args.gateKey, notice: args.notice.kind },
      "pipeline gate notice for a run that does not exist",
    );
    return;
  }
  const { stages } = loaded.definition.compiled;
  const { stageIndex } = parsePipelineGateKey(args.gateKey);
  await deps.deliveryRouter.notifyConversation(
    { kind: "pipeline_gate", key },
    loaded.run.conversationId,
    gateNoticeText(args.notice, {
      pipelineName: loaded.definition.name,
      stageId: stages[stageIndex]?.id ?? "",
      nextStageId: stages[stageIndex + 1]?.id ?? "",
    }),
  );
  // An open page reads the notice in history, where no chat may have taken it.
  deps.deliveryRouter.historyChanged(loaded.run.conversationId);
}
