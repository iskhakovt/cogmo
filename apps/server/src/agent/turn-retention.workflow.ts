/**
 * One run of the `turn-retention` Schedule (design/turn-workflow.md →
 * Retention), hourly: `sweepTurnRows` deletes the stray generated objects
 * and the child rows of terminal turns past the namespace's retention or
 * failed by the reconciler, and the delivery rows past retention whose owner
 * is closed or unknown. Each path deletes at most `TURN_RETENTION_BATCHES`
 * batches of `TURN_RETENTION_BATCH_SIZE` rows; the rest are the next run's.
 * History holds counts only.
 */

import { proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../temporal/flow/types.js";
import { TURN_RETENTION_OPTIONS } from "./handle-message/activity-options.js";
import type {
  TurnRetentionActivities,
  TurnRetentionSweep,
} from "./handle-message/turn-activities.js";

const { sweepTurnRows } = proxyActivities<TurnRetentionActivities>(TURN_RETENTION_OPTIONS);

/** Rows per transaction: terminal turns on the first path, delivery rows on the age path. */
const TURN_RETENTION_BATCH_SIZE = 100;

/** Transactions per path and run. */
const TURN_RETENTION_BATCHES = 10;

export function turnRetentionWorkflow(_args: CronArgs): Promise<TurnRetentionSweep> {
  return sweepTurnRows({
    batchSize: TURN_RETENTION_BATCH_SIZE,
    maxBatches: TURN_RETENTION_BATCHES,
  });
}
