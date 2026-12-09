/**
 * One run of `scheduled-task-fire` (`scheduled-task-fire.ts`): the fire's
 * admission, whose verdict is a committed fact every delivery of the fire,
 * duplicate, late or retried, reads again. It emits nothing: a dispatch owes
 * its arrival in the admission's transaction.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { AdmissionVerdict } from "./admit-scheduled-fire.js";
import type { ScheduledTaskFireActivities } from "./scheduled-task-fire.js";

const { admitScheduledFire } = proxyActivities<ScheduledTaskFireActivities>({
  // One transaction of a few statements, behind at most one task lock.
  startToCloseTimeout: "1m",
  // A thrown database error is retried; every verdict is final.
  retry: { maximumAttempts: 3 },
});

export async function scheduledTaskFireWorkflow(
  event: FlowEventOf<"agent/scheduled-task.fire">,
): Promise<AdmissionVerdict> {
  const { taskId, scheduledFor } = event.data;
  const verdict = await admitScheduledFire({ taskId, scheduledFor });
  match(verdict)
    .with({ kind: "dispatched" }, ({ conversationId, inboundId }) =>
      log.info("scheduled fire dispatched", { taskId, scheduledFor, conversationId, inboundId }),
    )
    .with({ kind: "skipped" }, ({ reason }) =>
      log.warn("scheduled fire skipped", { taskId, scheduledFor, reason }),
    )
    .with({ kind: "not_found" }, () =>
      log.info("scheduled fire's task or fire is gone", { taskId, scheduledFor }),
    )
    .exhaustive();
  return verdict;
}
