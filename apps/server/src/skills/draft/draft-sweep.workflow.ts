/** `skill-draft-sweep`'s run: owe every open skill draft a wake (`owe-draft-wakes.ts`). */

import { proxyActivities } from "@temporalio/workflow";
import { cronTriggerId } from "../../temporal/flow/cron.workflow.js";
import type { CronArgs } from "../../temporal/flow/types.js";
import type { SkillDraftActivities } from "./draft-activities.js";

const { oweDraftWakes } = proxyActivities<SkillDraftActivities>({
  startToCloseTimeout: "30s",
  // The wakes' ids are the run's, so a repeat owes none twice.
  retry: { maximumAttempts: 5 },
});

export function skillDraftSweepWorkflow({ functionId }: CronArgs): Promise<number> {
  return oweDraftWakes(cronTriggerId(functionId));
}
