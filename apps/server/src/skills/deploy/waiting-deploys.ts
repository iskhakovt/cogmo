import type { Question } from "../../agent/question.js";
import type { SkillRunner } from "../runner.js";
import { deployQuestion } from "./deploy-card.js";

/** The deploys that wait for the installation's owner, by skill, each as its message asks. */
export async function waitingDeploys(
  skillRunner: Pick<SkillRunner, "listAll" | "loadDeployOutcome">,
): Promise<readonly Question[]> {
  const pending = (await skillRunner.listAll()).flatMap(({ pendingDeploy }) =>
    pendingDeploy === null ? [] : [pendingDeploy.id],
  );
  const outcomes = await Promise.all(pending.map((id) => skillRunner.loadDeployOutcome(id)));
  // One decided since the listing waits no more.
  return outcomes.flatMap((outcome) =>
    outcome?.status === "pending_approval" ? [deployQuestion(outcome)] : [],
  );
}
