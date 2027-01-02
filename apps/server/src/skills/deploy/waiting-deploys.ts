import type { Question } from "../../agent/question.js";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import type { SkillRunner } from "../runner.js";
import type { SkillStore } from "../store/index.js";
import { deployQuestion, unreadableDeployQuestion } from "./deploy-card.js";

export interface WaitingDeploysDeps {
  runInTx: Transactor;
  skillStore: Pick<SkillStore, "listPendingDeploys" | "listAllSkills">;
  skillRunner: Pick<SkillRunner, "loadDeployOutcome">;
}

/**
 * The deploys that wait for the installation's owner, oldest first, each as
 * its message asks. One whose version doesn't read says so, and can only be
 * denied.
 */
export async function waitingDeploys({
  runInTx,
  skillStore,
  skillRunner,
}: WaitingDeploysDeps): Promise<readonly Question[]> {
  const { pending, skills } = await runInTx(async (tx) => ({
    pending: await skillStore.listPendingDeploys(tx),
    skills: await skillStore.listAllSkills(tx),
  }));
  const names = new Map(skills.map(({ id, name }) => [id, name]));
  const asked = await Promise.all(
    pending.map(async ({ id, skillId, gitSha }): Promise<Question[]> => {
      try {
        const outcome = await skillRunner.loadDeployOutcome(id);
        // One decided since the listing waits no more.
        return outcome?.status === "pending_approval" ? [deployQuestion(outcome)] : [];
      } catch (error) {
        logger.warn(
          { err: loggableError(error), pendingId: id },
          "a pending deploy's version didn't read",
        );
        const skillName = names.get(skillId) ?? skillId;
        return [unreadableDeployQuestion({ skillName, deployId: id, gitSha })];
      }
    }),
  );
  return asked.flat();
}
