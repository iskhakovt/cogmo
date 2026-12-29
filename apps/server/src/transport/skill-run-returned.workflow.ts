/** `skill-run-returned`'s run: deliver the result, or record that it could not be. */

import { isCancellation, proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { SkillResultVerdict } from "./deliver-skill-result.js";
import type { SkillRunReturnedActivities } from "./skill-run-returned.js";

const { deliverSkillResult } = proxyActivities<SkillRunReturnedActivities>({
  startToCloseTimeout: "2m",
  // A retry never sends again; it settles what the attempt before it left.
  retry: { maximumAttempts: 5 },
});

const { settleSkillResult } = proxyActivities<SkillRunReturnedActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 5 },
});

export async function skillRunReturnedWorkflow(
  event: FlowEventOf<"skills/run.returned">,
): Promise<SkillResultVerdict> {
  const { runId } = event.data;
  try {
    return await deliverSkillResult({ runId });
  } catch (error) {
    if (isCancellation(error)) throw error;
    return settleSkillResult({ runId });
  }
}
