import type { SkillRejection } from "../agent/coding/auto-register-skill.js";
import { type PerformOnSessionsDeps, performOnSessions } from "./perform-on-sessions.js";
import type { ChannelAction } from "./types.js";

type PostSkillDeployOutcome = Extract<ChannelAction, { kind: "post_skill_deploy_outcome" }>;

/**
 * Post a coding task's rejected register to every active session on its
 * conversation (design/skills-deploy.md → Notifications and undo). The rejection has
 * no row, so the auto-register calls this itself, with the name and errors it
 * holds, rather than emit an event that would carry them into history.
 */
export async function postSkillRejection(
  deps: PerformOnSessionsDeps,
  { conversationId, taskId, skillName, gitSha, errors }: SkillRejection,
): Promise<void> {
  await performOnSessions(deps, {
    conversationId,
    actionFor: (platformAddress): PostSkillDeployOutcome => ({
      kind: "post_skill_deploy_outcome",
      platformAddress,
      outcome: { status: "rejected", taskId, skillName, gitSha, errors },
    }),
    ids: { taskId },
  });
}
