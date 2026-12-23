/**
 * Cron runs. A Schedule starts a `cron` function's own workflow, or, for a
 * `cron` with a trigger, `cronTickWorkflow`, which enqueues the tick on the
 * function's lane. Either way the tick's id derives from the Schedule's
 * nominal time, which the server records in `TemporalScheduledStartTime`.
 */

import { defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import { ApplicationFailure, proxyActivities, workflowInfo } from "@temporalio/workflow";
import type { FlowActivities } from "./activities.js";
import type { CronArgs } from "./types.js";

const SCHEDULED_START = defineSearchAttributeKey(
  "TemporalScheduledStartTime",
  SearchAttributeType.DATETIME,
);

const { startRun } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

/** The Schedule's nominal time for this run, RFC 3339. */
function scheduledTime(): string {
  const scheduled = workflowInfo().typedSearchAttributes.get(SCHEDULED_START);
  if (scheduled === undefined) {
    throw ApplicationFailure.nonRetryable(
      `${workflowInfo().workflowId} wasn't started by a Schedule`,
      "not_scheduled",
    );
  }
  return scheduled.toISOString();
}

/**
 * The trigger id of the cron run executing this workflow,
 * `cron:<functionId>:<scheduled time>`: what its emits derive their ids from.
 *
 * @public for a domain cron workflow that emits. None does yet: only a test
 * workflow calls it (`temporal/test/handlers.workflow.ts`).
 */
export function cronTriggerId(functionId: string): string {
  return `cron:${functionId}:${scheduledTime()}`;
}

export async function cronTickWorkflow(args: CronArgs): Promise<void> {
  const time = scheduledTime();
  await startRun({
    functionId: args.functionId,
    event: {
      name: "flow/cron.tick",
      id: `cron:${args.functionId}:${time}`,
      data: { functionId: args.functionId, scheduledTime: time },
    },
  });
}
