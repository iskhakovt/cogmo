import { match } from "ts-pattern";
import {
  type AnsweredFrom,
  type AnswerSource,
  ownerOnly,
  type QuestionAnswerers,
  type QuestionOutcome,
} from "../../agent/question.js";
import type { AgentStore } from "../../agent/store/index.js";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { loggableError } from "../../util/loggable-error.js";
import type { SkillRunner } from "../runner.js";
import type { SkillDraftStore } from "../store/drafts.js";
import type { SkillStore } from "../store/index.js";
import { NON_FAST_FORWARD_AT_APPROVE } from "./approve.js";
import { deployQuestion, shortSha } from "./deploy-card.js";
import { type DeployTap, parseDeployCode } from "./deploy-code.js";
import type { DeployOutcome } from "./load-deploy-outcome.js";
import type { SkillDeployOrigin } from "./origin.js";
import type { RolledBack } from "./rollback-deploy.js";

export interface DeployQuestionDeps {
  /** The installation's owner, who alone decides on a deploy. */
  ownerUserId: string;
  runInTx: Transactor;
  skillRunner: Pick<
    SkillRunner,
    "loadDeployOutcome" | "approveDeploy" | "denyDeploy" | "rollbackDeploy" | "deregister"
  >;
  skillStore: Pick<SkillStore, "getDeployById" | "getSkillById">;
  draftStore: Pick<SkillDraftStore, "getDraftAwaiting">;
  agentStore: Pick<AgentStore, "getConversation">;
  /** Hurries the wake an approve or deny owes a draft. */
  relay: Pick<OwedEventRelay, "wake">;
  /** A `page` lists pending deploys whole (`waitingDeploys`), and answers those alone. */
  answeredFrom: AnsweredFrom;
}

/**
 * A deploy written longer than this may have been cut above a `skill:` button:
 * one Telegram message, less room for the longer wording of 3.1.0 and before.
 */
const CUT_ABOVE = 3_500;

/** What the owner decides on a deploy's message: Approve, Deny, Disable or Roll back. */
export function deployQuestions(deps: DeployQuestionDeps): QuestionAnswerers {
  const answer = ownerOnly(deps.ownerUserId, async (code, userId, source) => {
    const tap = parseDeployCode(code);
    if (tap === null || (deps.answeredFrom === "page" && !listedOnPage(tap))) return null;
    const origin = () => originOf(deps, userId, source);
    return match(tap)
      .with({ action: "approve" }, async (approval) => approve(deps, approval, await origin()))
      .with({ action: "deny" }, ({ pendingId }) => deny(deps, pendingId))
      .with({ action: "disable" }, ({ skillId }) => disable(deps, skillId))
      .with({ action: "rollback" }, async ({ deployId }) =>
        rollBack(deps, deployId, await origin()),
      )
      .exhaustive();
  });
  return new Map([
    ["skill2", answer],
    ["skill", answer],
  ]);
}

function listedOnPage(tap: DeployTap): boolean {
  return tap.action === "deny" || (tap.action === "approve" && tap.whole);
}

/** Who a schedule the answer puts live runs as: the owner, as the chat's conversation has them. */
async function originOf(
  { runInTx, agentStore }: DeployQuestionDeps,
  userId: string,
  { identityId, conversationId }: AnswerSource,
): Promise<SkillDeployOrigin> {
  const conversation =
    conversationId === null
      ? undefined
      : await runInTx((tx) => agentStore.getConversation(tx, conversationId));
  return {
    kind: "user",
    actor: { identityId, userId },
    conversation: conversation
      ? { userId: conversation.userId, profileId: conversation.profileId }
      : null,
  };
}

async function approve(
  deps: DeployQuestionDeps,
  { pendingId, whole }: { pendingId: string; whole: boolean },
  origin: SkillDeployOrigin,
): Promise<QuestionOutcome> {
  // Read ahead for an answer without any git work. A decision landing between
  // this read and the approve is the runner's own guard's to catch.
  const deploy = await deps.runInTx((tx) => deps.skillStore.getDeployById(tx, pendingId));
  if (!deploy) return notFound(pendingId);
  if (deploy.status !== "pending_approval") return notPending(deploy.status);

  const reasked = whole ? null : await askWhole(deps, pendingId);
  if (reasked !== null) return reasked;

  const draftName = await draftAwaiting(deps, pendingId);
  const result = await deps.skillRunner.approveDeploy({ pendingId, origin });
  if (result.status === "live") {
    if (draftName !== null) void deps.relay.wake();
    return replacedBy(
      `✅ Approved: '${result.name}' is now live (${shortSha(result.gitSha)}).`,
      "Approved",
    );
  }
  const reason =
    (result.status === "rejected" ? result.errors[0] : undefined) ??
    `unexpected status '${result.status}'`;
  // The runner's rejection is a string; the two that end the question are
  // recovered by prefix until it is tagged (todo.md → Tag the deploy rejection).
  if (reason.startsWith("deploy_not_found")) return notFound(pendingId);
  const decided = /^deploy_not_pending: status is '([a-z_]+)'$/.exec(reason)?.[1];
  if (decided !== undefined) return notPending(decided);
  // Nothing to rebase by hand: the draft's next task starts from the new main.
  const advice =
    draftName !== null && reason === NON_FAST_FORWARD_AT_APPROVE
      ? "the skill library has changed since. Tap Deny, then Retry on the draft's card"
      : reason;
  return stillOpen(`Approve failed: ${advice}`);
}

/** Asks about a pending deploy again if its message may have been cut; null when it was whole. */
async function askWhole(
  { skillRunner }: DeployQuestionDeps,
  pendingId: string,
): Promise<QuestionOutcome | null> {
  let outcome: DeployOutcome | null;
  try {
    outcome = await skillRunner.loadDeployOutcome(pendingId);
  } catch (error) {
    logger.warn({ err: loggableError(error), pendingId }, "a pending deploy's version didn't read");
    return stillOpen("Approve failed: this version couldn't be read, so nothing was approved.");
  }
  if (outcome?.status !== "pending_approval") return null;
  const asked = deployQuestion(outcome);
  if (asked.text.length <= CUT_ABOVE) return null;
  const text = "This deploy may be cut short here, so it wasn't approved. It follows in full.";
  return { toast: text, question: { kind: "ask", text, asked } };
}

async function deny(deps: DeployQuestionDeps, pendingId: string): Promise<QuestionOutcome> {
  const draftName = await draftAwaiting(deps, pendingId);
  return (await deps.skillRunner.denyDeploy({ pendingId })).match(
    () => {
      if (draftName !== null) void deps.relay.wake();
      return replacedBy(
        draftName === null
          ? "❌ Deploy denied — main did not move. Register again to retry."
          : `❌ Turned down this version of ${draftName}. The draft keeps its code.`,
        "Denied",
      );
    },
    (error) =>
      match(error)
        .with({ kind: "not_found" }, () => notFound(pendingId))
        .with({ kind: "not_pending" }, ({ status }) => notPending(status))
        .exhaustive(),
  );
}

async function disable(deps: DeployQuestionDeps, skillId: string): Promise<QuestionOutcome> {
  const skill = await deps.runInTx((tx) => deps.skillStore.getSkillById(tx, skillId));
  if (!skill) return replacedBy("This skill no longer exists. Use /skills to list.");
  return match(await deps.skillRunner.deregister({ name: skill.name }))
    .with({ kind: "deregistered" }, ({ name }) =>
      replacedBy(`🚫 Skill ${name} disabled. /enable ${name} re-enables it.`, "Disabled"),
    )
    .with({ kind: "rejected", reason: "not_found" }, ({ name }) =>
      replacedBy(`No skill named "${name}". Use /skills to list.`),
    )
    .exhaustive();
}

async function rollBack(
  deps: DeployQuestionDeps,
  deployId: string,
  origin: SkillDeployOrigin,
): Promise<QuestionOutcome> {
  return (await deps.skillRunner.rollbackDeploy({ deployId, origin })).match(
    (rolledBack) =>
      match(rolledBack)
        .with({ kind: "restored" }, (r) => replacedBy(rolledBackText(r), "Rolled back"))
        .with({ kind: "already_rolled_back" }, (r) =>
          replacedBy(rolledBackText(r), "Already rolled back"),
        )
        .with({ kind: "unchanged" }, ({ skillName, restoredGitSha }) =>
          replacedBy(`↩️ ${skillName} already runs ${shortSha(restoredGitSha)}.`, "Already live"),
        )
        .exhaustive(),
    (error) =>
      match(error)
        .with({ kind: "not_found" }, () => notFound(deployId))
        .with({ kind: "superseded" }, () =>
          replacedBy(
            "A later deploy or rollback replaced this version; roll back with `cogmo skills rollback`, or from the newer deploy's message.",
          ),
        )
        .with({ kind: "not_an_edit" }, () =>
          stillOpen(
            "Roll back failed: the deploy did not go live, or replaced no other live version",
          ),
        )
        .with({ kind: "refused" }, ({ reason }) => stillOpen(`Roll back failed: ${reason}`))
        .exhaustive(),
  );
}

/** The same whether this tap or an earlier one did it, so a second tap leaves the message as it is. */
function rolledBackText(r: RolledBack): string {
  return `↩️ Rolled back ${r.skillName} to ${shortSha(r.restoredGitSha)} (now live at ${shortSha(r.gitSha)}).`;
}

/** The name of the draft that waits on `deployId`; null when none does. */
async function draftAwaiting(
  { runInTx, draftStore }: DeployQuestionDeps,
  deployId: string,
): Promise<string | null> {
  const draft = await runInTx((tx) => draftStore.getDraftAwaiting(tx, deployId));
  return draft?.skillName ?? null;
}

function notFound(deployId: string): QuestionOutcome {
  return replacedBy(`Skill deploy ${deployId.slice(0, 8)}… not found.`);
}

function notPending(status: string): QuestionOutcome {
  return replacedBy(`This deploy can't be acted on (status: ${status}).`);
}

/** Nothing was written, so the same buttons still apply. */
function stillOpen(toast: string): QuestionOutcome {
  return { toast, question: { kind: "keep" } };
}

/** The message becomes `text`, and its buttons go. */
function replacedBy(text: string, toast?: string): QuestionOutcome {
  return { toast: toast ?? text, question: { kind: "replace", text } };
}
