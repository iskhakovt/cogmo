/**
 * One run of the `turn-reconcile` Schedule (design/turn-workflow.md →
 * Stranded work and the reconciler), every 5 minutes: it records again each
 * settlement wake no admission consumed, fails `abandoned` each held turn
 * whose workflow is closed or unknown, and delivers each `owed` reply row a
 * closed turn workflow still owes, `failDelivery` once `deliverToSession`
 * runs out. An abandon that failed a pipeline's run sends the run's notice,
 * best-effort: nothing answers a stage's prompt again. The settlement scan
 * runs first, so the wake an abandon records meets the next run's scan, not
 * this one's. Each scan returns at most `TURN_RECONCILE_SCAN_LIMIT` rows,
 * oldest first; the rest are the next run's. Every write is a guarded
 * transition, so a run that fails or overlaps a lane report changes nothing
 * twice. History holds ids, kinds and counts only. The run's phase is readable
 * through `turnReconcileStateQuery`.
 */

import { defineQuery, proxyActivities, setHandler } from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import { rethrowUnlessActivityFailure } from "../temporal/activity-failure.js";
import type { CronArgs } from "../temporal/flow/types.js";
import {
  TURN_ACTIVITY_OPTIONS,
  TURN_RECONCILE_OPTIONS,
} from "./handle-message/activity-options.js";
import type {
  OwedDelivery,
  TurnActivities,
  TurnReconcileActivities,
} from "./handle-message/turn-activities.js";
import { notifyRun } from "./pipeline/end-stage.js";
import type { StageRunFailed } from "./pipeline/fail-stage-turn.js";

const reconcile = proxyActivities<TurnReconcileActivities>(TURN_RECONCILE_OPTIONS);

const { deliverToSession } = proxyActivities<Pick<TurnActivities, "deliverToSession">>(
  TURN_ACTIVITY_OPTIONS.deliverToSession,
);

const { failDelivery } = proxyActivities<Pick<TurnActivities, "failDelivery">>(
  TURN_ACTIVITY_OPTIONS.failDelivery,
);

/** The most rows one scan returns: one result stays far under the payload limit. */
const TURN_RECONCILE_SCAN_LIMIT = 50;

/** Which scan the run is on. */
export type TurnReconcilePhase =
  { kind: "settlements" } | { kind: "stranded" } | { kind: "deliveries" } | { kind: "done" };

export const turnReconcileStateQuery = defineQuery<TurnReconcilePhase>("turnReconcileState");

/**
 * What the run changed: turns it failed `abandoned`, settlement wakes it
 * recorded again, delivery rows its sends settled, and rows it failed
 * `out_of_attempts`.
 */
export interface TurnReconcileSummary {
  abandoned: number;
  rewoken: number;
  delivered: number;
  failedDeliveries: number;
}

export async function turnReconcileWorkflow(_args: CronArgs): Promise<TurnReconcileSummary> {
  let phase: TurnReconcilePhase = { kind: "settlements" };
  setHandler(turnReconcileStateQuery, () => ({ ...phase }));
  const summary: TurnReconcileSummary = {
    abandoned: 0,
    rewoken: 0,
    delivered: 0,
    failedDeliveries: 0,
  };
  const limit = TURN_RECONCILE_SCAN_LIMIT;

  const { settlements } = await reconcile.listOwedSettlements({ limit });
  for (const settlement of settlements) {
    const verdict = await reconcile.rewakeSettlement(settlement);
    summary.rewoken += match(verdict)
      .with({ kind: "rewoken" }, () => 1)
      .with({ kind: "stale" }, () => 0)
      .exhaustive();
  }

  phase = { kind: "stranded" };
  const { turns } = await reconcile.listStrandedTurns({ limit });
  for (const turn of turns) {
    const outcome = await reconcile.abandonTurn(turn);
    // The conversation is gone, and its turn with it.
    if (!outcome.ok) continue;
    summary.abandoned += await match(outcome.value)
      .with({ kind: "failed" }, async ({ stageRun }) => {
        await notifyStageRunFailed(stageRun);
        return 1;
      })
      .with({ kind: P.union("armed", "no_turn", "settled", "superseded") }, async () => 0)
      .exhaustive();
  }

  phase = { kind: "deliveries" };
  const { deliveries } = await reconcile.listOwedDeliveries({ limit });
  for (const delivery of deliveries) {
    const settled = await deliver(delivery);
    summary.delivered += settled.delivered;
    summary.failedDeliveries += settled.failed;
  }

  phase = { kind: "done" };
  return summary;
}

/** The notice of a run an abandon failed; none for a chat turn's, or for a run the abandon left. */
async function notifyStageRunFailed(stageRun: StageRunFailed | null): Promise<void> {
  await match(stageRun)
    .with({ kind: "failed" }, ({ runId }) => notifyRun({ runId, notice: "failed" }))
    .with({ kind: "left" }, null, async () => {})
    .exhaustive();
}

/**
 * One owed row: `deliverToSession` with no session streams, since the closed
 * turn's stream report is gone and every session reads uncovered; out of
 * attempts, `failDelivery`.
 */
async function deliver(delivery: OwedDelivery): Promise<{ delivered: number; failed: number }> {
  try {
    const outcome = await deliverToSession({ ...delivery, streams: [] });
    // `deliverToSession` returns no error outcome: every failure is thrown.
    if (!outcome.ok) return outcome.error;
    return match(outcome.value)
      .with({ kind: P.union("delivered", "skipped") }, () => ({ delivered: 1, failed: 0 }))
      .with({ kind: P.union("settled", "gone") }, () => ({ delivered: 0, failed: 0 }))
      .exhaustive();
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    const failed = await failDelivery(delivery);
    return match(failed)
      .with({ kind: "failed" }, () => ({ delivered: 0, failed: 1 }))
      .with({ kind: P.union("settled", "gone") }, () => ({ delivered: 0, failed: 0 }))
      .exhaustive();
  }
}
