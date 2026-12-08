/** `scheduled-task-ticker`'s run: advance the due rows, owing their fires (`ticker.ts`). */

import { log, proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../../temporal/flow/types.js";
import type { SchedulingTickerActivities } from "./ticker.js";

const { advanceDueScheduledTasks } = proxyActivities<SchedulingTickerActivities>({
  startToCloseTimeout: "1m",
  // One attempt: an attempt that threw rolled back, and the next minute's
  // tick re-locks its rows. An attempt that committed owed its fires in the
  // same transaction, whether or not Temporal records its result.
  retry: { maximumAttempts: 1 },
});

export async function scheduledTaskTickerWorkflow(_args: CronArgs): Promise<{ picked: number }> {
  const { picked } = await advanceDueScheduledTasks();
  if (picked > 0) log.info("ticker advanced", { picked });
  return { picked };
}
