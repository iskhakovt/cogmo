/** `skill-venvs-reaper`'s run: one reap of unreachable skill dependencies (`deps-reaper-function.ts`). */

import { proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../temporal/flow/types.js";
import type { SkillDepsReaperActivities, SkillDepsReapSummary } from "./deps-reaper-function.js";

const { reapUnreachableSkillDeps } = proxyActivities<SkillDepsReaperActivities>({
  // A reaper container's exec gives up after a minute; its create and teardown are the rest.
  startToCloseTimeout: "10m",
  // A tick heartbeats every 10 s (`heartbeating`), so a dead worker shows within a minute.
  heartbeatTimeout: "1m",
  // Another tick fires tomorrow regardless; a transient sandbox failure today isn't retried for hours.
  retry: { maximumAttempts: 1 },
});

export function skillVenvsReaperWorkflow(_args: CronArgs): Promise<SkillDepsReapSummary> {
  return reapUnreachableSkillDeps();
}
