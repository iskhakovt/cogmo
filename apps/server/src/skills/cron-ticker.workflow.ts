/** `skill-cron-ticker`'s run: advance the due rows, owing their fires (`cron-ticker.ts`). */

import { log, proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../temporal/flow/types.js";
import type { SkillCronTickerActivities } from "./cron-ticker.js";

const { advanceDueSkillSchedules } = proxyActivities<SkillCronTickerActivities>({
  startToCloseTimeout: "1m",
  // An attempt that threw rolled back, so re-locking is safe; one that
  // committed owed its fires in the same transaction, so a retry after a
  // lost result finds nothing due and succeeds. A run in retry backoff holds
  // the Schedule's single flight, so later ticks are skipped meanwhile and
  // the retry locks every row due by then.
  retry: { maximumAttempts: 4 },
});

export async function skillCronTickerWorkflow(_args: CronArgs): Promise<{ picked: number }> {
  const { picked } = await advanceDueSkillSchedules();
  if (picked > 0) log.info("ticker advanced", { picked });
  return { picked };
}
