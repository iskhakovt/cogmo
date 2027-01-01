/**
 * `skill-run-returned` (design/skills-runs.md → Scheduled results): one run per
 * scheduled skill run that returned something, which sends the result to its
 * user. The result is read inside the activity, so none of it reaches history.
 */

import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import {
  type DeliverSkillResultDeps,
  deliverSkillResult,
  settleSkillResult,
} from "./deliver-skill-result.js";
import type { NoticeVerdict } from "./send-notice.js";

export const skillRunReturnedFunction: RegisteredFunction = defineFunction({
  id: "skill-run-returned",
  trigger: "skills/run.returned",
  workflowType: "skillRunReturnedWorkflow",
});

export interface SkillRunReturnedActivities {
  /** Place the result in a conversation and send it, once however often this runs. */
  deliverSkillResult(args: { runId: string }): Promise<NoticeVerdict>;
  /** Record how a delivery that failed for good ended. */
  settleSkillResult(args: { runId: string }): Promise<NoticeVerdict>;
}

export function createSkillRunReturnedActivities(
  deps: DeliverSkillResultDeps,
): SkillRunReturnedActivities {
  return {
    deliverSkillResult: (args) => deliverSkillResult(deps, args),
    settleSkillResult: (args) => settleSkillResult(deps, args),
  };
}
