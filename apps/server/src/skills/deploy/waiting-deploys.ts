import type { Question } from "../../agent/question.js";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import type { SkillRunner } from "../runner.js";
import { deployQuestion, unreadableDeployQuestion } from "./deploy-card.js";

/**
 * The deploys that wait for the installation's owner, by skill, each as its
 * message asks. One whose version doesn't read says so, and can only be denied.
 */
export async function waitingDeploys(
  skillRunner: Pick<SkillRunner, "listAll" | "loadDeployOutcome">,
): Promise<readonly Question[]> {
  const pending = (await skillRunner.listAll()).flatMap(({ name, pendingDeploy }) =>
    pendingDeploy === null ? [] : [{ skillName: name, deployId: pendingDeploy.id }],
  );
  const asked = await Promise.all(
    pending.map(async (deploy): Promise<Question[]> => {
      try {
        const outcome = await skillRunner.loadDeployOutcome(deploy.deployId);
        // One decided since the listing waits no more.
        return outcome?.status === "pending_approval" ? [deployQuestion(outcome)] : [];
      } catch (error) {
        logger.warn(
          { err: loggableError(error), pendingId: deploy.deployId },
          "a pending deploy's version didn't read",
        );
        return [unreadableDeployQuestion(deploy)];
      }
    }),
  );
  return asked.flat();
}
