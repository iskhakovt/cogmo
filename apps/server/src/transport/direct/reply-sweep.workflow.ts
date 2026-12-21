/** `direct-reply-sweep`'s run: one sweep of expired feed entries (`reply-sweep.ts`). */

import { proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../../temporal/flow/types.js";
import type { DirectReplySweepActivities } from "./reply-sweep.js";
import type { DirectReplySweep } from "./sweep-direct-replies.js";

const { sweepDirectReplies } = proxyActivities<DirectReplySweepActivities>({
  startToCloseTimeout: "10m",
  // The sweep heartbeats every 10 s (`heartbeating`), so a dead worker shows within a minute.
  heartbeatTimeout: "1m",
  // Each attempt resumes from the rows left: an object already gone is done.
  retry: { maximumAttempts: 3 },
});

export function directReplySweepWorkflow(_args: CronArgs): Promise<DirectReplySweep> {
  return sweepDirectReplies();
}
