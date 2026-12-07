/** `scheduled-task-ticker`'s run: advance the due rows, then emit their fires (`ticker.ts`). */

import { log, proxyActivities } from "@temporalio/workflow";
import type { FlowActivities } from "../../temporal/flow/activities.js";
import type { CronArgs } from "../../temporal/flow/types.js";
import type { SchedulingTickerActivities } from "./ticker.js";

const { advanceDueScheduledTasks } = proxyActivities<SchedulingTickerActivities>({
  startToCloseTimeout: "1m",
  // One attempt: an attempt that threw rolled back, and the next minute's
  // tick re-locks its rows. Known window: an attempt that outlives the
  // timeout, or commits and dies before Temporal records its result, can
  // still commit; its rows are advanced and their fires are never sent.
  retry: { maximumAttempts: 1 },
});

// The advance has committed: the emit is the only path left to its fires.
const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

export async function scheduledTaskTickerWorkflow(_args: CronArgs): Promise<{ picked: number }> {
  const fires = await advanceDueScheduledTasks();
  if (fires.length === 0) return { picked: 0 };
  await emit(
    fires.map((fire) => ({
      name: "agent/scheduled-task.fire",
      id: `${fire.taskId}:${fire.scheduledFor}`,
      data: fire,
    })),
  );
  log.info("ticker fan-out", { picked: fires.length });
  return { picked: fires.length };
}
