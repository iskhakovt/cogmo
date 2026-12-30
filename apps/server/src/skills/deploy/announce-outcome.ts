import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { buildSkillsDeployOutcomeEvent } from "../../temporal/events.js";
import { loggableError } from "../../util/loggable-error.js";
import type { RegisterResult } from "./register-result.js";

const log = logger.child({ component: "skills.announce-outcome" });

/**
 * Tell the user how a register ended (design/skills-deploy.md → Notifications and
 * undo): emit `skills/deploy/outcome` for the deploy's conversation, where
 * `skill-deploy-outcome` posts the deploy with its facts and buttons. A
 * `no_op` and an `auto` deploy announce nothing, and neither does a
 * rejection, which has no row to name: `register_skill`'s reaches the user
 * through the model, and the coding-task auto-register posts its own. Runs
 * after the deploy commits, so a failed emit is logged and dropped rather
 * than failing a deploy that already happened: `/skills` names every skill
 * and its pending deploy.
 */
export async function announceDeployOutcome(
  deps: { publisher: EventPublisher },
  args: { result: RegisterResult; conversationId: string },
): Promise<void> {
  const { result, conversationId } = args;
  const deployId = announcedDeployId(result);
  if (deployId === null) return;
  try {
    await deps.publisher.send(buildSkillsDeployOutcomeEvent({ conversationId, deployId }));
  } catch (err) {
    log.error(
      { err: loggableError(err), status: result.status, deployId, conversationId },
      "failed to emit skills/deploy/outcome; /skills still lists the deploy",
    );
  }
}

function announcedDeployId(result: RegisterResult): string | null {
  return match(result)
    .returnType<string | null>()
    .with({ status: "live", riskTier: "auto" }, () => null)
    .with({ status: "live" }, { status: "pending_approval" }, ({ deployId }) => deployId)
    .with({ status: "no_op" }, { status: "rejected" }, () => null)
    .exhaustive();
}
