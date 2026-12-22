/** `skill-deploy-outcome`'s run: one post per announced deploy, through each session's channel. */

import { proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type {
  SkillDeployOutcomeActivities,
  SkillDeployOutcomePost,
} from "./skill-deploy-outcome.js";

const { postSkillDeployOutcome } = proxyActivities<SkillDeployOutcomeActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

export async function skillDeployOutcomeWorkflow(
  event: FlowEventOf<"skills/deploy/outcome">,
): Promise<SkillDeployOutcomePost[]> {
  return postSkillDeployOutcome(event.data);
}
