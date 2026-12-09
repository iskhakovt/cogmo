/** `skill-runs-sweeper`'s run: one sweep (`runs-sweeper.ts`). */

import { proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../temporal/flow/types.js";
import type { SkillRunsSweeperActivities, SweepSummary } from "./runs-sweeper.js";

const { sweepStuckSkillRuns } = proxyActivities<SkillRunsSweeperActivities>({
  startToCloseTimeout: "5m",
  // A failed sweep leaves every row as it was; the next tick, 5 min later, repeats it.
  retry: { maximumAttempts: 1 },
});

export function skillRunsSweeperWorkflow(_args: CronArgs): Promise<SweepSummary> {
  return sweepStuckSkillRuns();
}
