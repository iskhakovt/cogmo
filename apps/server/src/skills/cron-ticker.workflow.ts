/** `skill-cron-ticker`'s run: advance the due rows, then emit their fires (`cron-ticker.ts`). */

import { log, proxyActivities } from "@temporalio/workflow";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { CronArgs } from "../temporal/flow/types.js";
import type { SkillCronTickerActivities } from "./cron-ticker.js";

const { advanceDueSkillSchedules } = proxyActivities<SkillCronTickerActivities>({
  startToCloseTimeout: "1m",
  // An attempt that threw rolled back, so re-locking is safe. A run in retry
  // backoff holds the Schedule's single flight, so later ticks are skipped
  // meanwhile and the retry locks every row due by then. Known window: an
  // attempt that outlives the timeout, or commits and dies before Temporal
  // records its result, can still commit; its rows are advanced and their
  // fires are never sent, and the retry finds nothing due and succeeds.
  retry: { maximumAttempts: 4 },
});

// The advance has committed: the emit is the only path left to its fires.
const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

export async function skillCronTickerWorkflow(_args: CronArgs): Promise<{ picked: number }> {
  const fires = await advanceDueSkillSchedules();
  if (fires.length === 0) return { picked: 0 };
  await emit(
    fires.map((fire) => ({
      name: "skills/cron.fire",
      id: `${fire.skillId}:${fire.scheduledFor}`,
      data: fire,
    })),
  );
  log.info("ticker fan-out", { picked: fires.length });
  return { picked: fires.length };
}
