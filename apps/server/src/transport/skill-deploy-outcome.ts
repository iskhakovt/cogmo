/**
 * `skill-deploy-outcome` (design/skills-deploy.md → Notifications and undo): posts a
 * deploy a register made to every active session on its conversation, as a
 * `post_skill_deploy_outcome` action of the session's channel
 * (design/transport/adapters.md → Channel actions). The deploy's row and
 * manifest are read inside the activity, so neither the skill's name nor its
 * facts reach history, and the rows decide the message: a pending deploy
 * approved in between posts as live, and a denied one, or a live one the
 * skill no longer runs, not at all. Tried once: a retry could post it twice,
 * and `/skills` lists the deploy.
 */

import type { SkillRunner } from "../skills/runner.js";
import type { SkillsDeployOutcomeData } from "../temporal/events.js";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import {
  type PerformOnSessionsDeps,
  performOnSessions,
  type SessionAction,
} from "./perform-on-sessions.js";
import type { ChannelAction } from "./types.js";

export const skillDeployOutcomeFunction: RegisteredFunction = defineFunction({
  id: "skill-deploy-outcome",
  trigger: "skills/deploy/outcome",
  workflowType: "skillDeployOutcomeWorkflow",
});

type PostSkillDeployOutcome = Extract<ChannelAction, { kind: "post_skill_deploy_outcome" }>;

/** One session's post: its channel, and that channel's verdict. */
export type SkillDeployOutcomePost = SessionAction<PostSkillDeployOutcome>;

export interface SkillDeployOutcomeActivities {
  postSkillDeployOutcome(deploy: SkillsDeployOutcomeData): Promise<SkillDeployOutcomePost[]>;
}

export interface SkillDeployOutcomeDeps extends PerformOnSessionsDeps {
  skillRunner: Pick<SkillRunner, "loadDeployOutcome">;
}

export function createSkillDeployOutcomeActivities(
  deps: SkillDeployOutcomeDeps,
): SkillDeployOutcomeActivities {
  return {
    async postSkillDeployOutcome({ conversationId, deployId }) {
      const outcome = await deps.skillRunner.loadDeployOutcome(deployId);
      if (outcome === null) return [];
      return performOnSessions(deps, {
        conversationId,
        actionFor: (platformAddress): PostSkillDeployOutcome => ({
          kind: "post_skill_deploy_outcome",
          platformAddress,
          outcome,
        }),
        ids: { deployId },
      });
    },
  };
}
