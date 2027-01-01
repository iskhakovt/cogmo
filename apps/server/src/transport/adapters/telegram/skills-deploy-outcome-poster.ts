import { match } from "ts-pattern";
import { logger } from "../../../logger.js";
import { describeSecret, replacedGitSha } from "../../../skills/deploy/deploy-facts.js";
import type { SkillRiskReason } from "../../../skills/risk-reasons.js";
import {
  buildSkillsApprovalKeyboard,
  buildSkillsLiveKeyboard,
  type SkillsInlineKeyboardMarkup,
} from "../../../skills/skills-keyboard.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { fitTelegramMessage } from "./message-limit.js";

type PostSkillDeployOutcome = Extract<ChannelAction, { kind: "post_skill_deploy_outcome" }>;
type SkillDeployOutcome = PostSkillDeployOutcome["outcome"];
type DeployedOutcome = Extract<SkillDeployOutcome, { status: "live" | "pending_approval" }>;

/** Each risk reason as the deploy message names it (design/skills-deploy.md → Reasons). */
const REASON_LABELS: Readonly<Record<SkillRiskReason, string>> = {
  binding_unenforced: "a bound secret this deployment cannot substitute yet",
  egress_network_missing: "container network access without the egress proxy",
  egress_listener_missing: "network access without the egress listener",
  opted_in: "matches a class you opted in to approving",
  first_deploy: "a first deploy",
  manifest_widened: "widens the live version's manifest",
  wasm_unhardened: "the wasm tier runs without its hardened boundary",
  container_unenforced: "container egress is not enforced",
  container_shared_worker: "the container tier shares a worker between tasks",
  acting_effect: "an acting effect (write, send, delete, financial or subprocess)",
  unlisted_dependency: "a dependency on neither list",
  sensitive_dependency: "a dependency on the approve list",
  paid_call: "a paid call",
  raw_secret: "a secret without a binding",
  reads_and_egress: "reads data and reaches the network",
  no_review_panel: "no review panel stands in for you",
  container_tier: "the container tier",
  approve_gating_effect: "an effect that needs approval",
  secrets_with_network: "a secret together with network access",
  secret_breadth: "three or more secrets",
  declared_effect: "declares effects",
  network_declared: "reaches the network",
  classifier_fallback: "the classifier could not read the body",
};

/**
 * The message for a deploy outcome (design/skills-deploy.md → Notifications and
 * undo). Plain text on purpose: skill names, descriptions and errors are
 * manifest-author-controlled, and a Markdown parse failure would 400 the
 * whole send. A section with nothing to say is left out.
 */
function deployOutcomeText(outcome: SkillDeployOutcome): string {
  return match(outcome)
    .with({ status: "live" }, (live) => {
      const priorSha = replaced(live);
      const headline =
        priorSha !== null
          ? `✅ Skill ${live.skillName} updated ${shortSha(priorSha)} → ${shortSha(live.gitSha)}`
          : `✅ Skill ${live.skillName} is live`;
      return [
        headline,
        live.facts.description,
        "",
        // Only an approval puts an `approve` deploy live, and its schedule
        // then runs as the approver. A later enable makes it the enabler, so
        // the line says what the deploy set.
        ...factLines(
          live,
          `deployed to run as whoever ${live.riskTier === "approve" ? "approved" : "registered"} it`,
        ),
      ].join("\n");
    })
    .with({ status: "pending_approval" }, (pending) => {
      const priorSha = replaced(pending);
      const commit =
        priorSha !== null
          ? `Commit: ${shortSha(pending.gitSha)}, replacing ${shortSha(priorSha)}`
          : `Commit: ${shortSha(pending.gitSha)}`;
      return [
        `🛡️ Skill deploy awaiting approval: ${pending.skillName}`,
        pending.facts.description,
        "",
        ...factLines(pending, "runs as whoever approves it"),
        commit,
        "",
        "Approve puts it live. Deny turns this version down.",
      ].join("\n");
    })
    .with({ status: "rejected" }, (rejected) => {
      const subject = rejected.skillName || shortSha(rejected.gitSha) || "unknown branch";
      return [`❌ Skill register rejected: ${subject}`, ...rejected.errors].join("\n");
    })
    .exhaustive();
}

/** The reasons, effects, hosts, secrets, dependencies and schedule, one line each when present. */
function factLines({ riskTier, facts }: DeployedOutcome, runsAs: string): string[] {
  const { declared, detected } = facts.effects;
  const effects =
    declared.length === 0 && detected.length === 0
      ? "Effects: none"
      : `Effects: declared ${listOrNone(declared)}; detected ${listOrNone(detected)}`;
  return [
    ...(facts.reasons.length > 0
      ? [`Why ${riskTier}: ${facts.reasons.map((r) => REASON_LABELS[r]).join("; ")}`]
      : []),
    effects,
    ...(facts.hosts.length > 0 ? [`Hosts: ${facts.hosts.join(", ")}`] : []),
    ...(facts.secrets.length > 0
      ? [`Secrets: ${facts.secrets.map(describeSecret).join(", ")}`]
      : []),
    ...(facts.dependencies.length > 0 ? [`Dependencies: ${facts.dependencies.join(", ")}`] : []),
    ...(facts.schedule !== null ? [`Schedule: ${facts.schedule} — ${runsAs}`] : []),
  ];
}

/** The sha an edit replaced; null for a deploy that replaced no other version. */
function replaced({ gitSha, facts }: DeployedOutcome): string | null {
  return replacedGitSha({ gitSha, priorGitSha: facts.priorGitSha });
}

function listOrNone(items: readonly string[]): string {
  return items.length > 0 ? items.join(", ") : "none";
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** Where to decide a deploy whose facts are more than one message shows. */
export function tooLongToApprove({
  skillName,
  gitSha,
  deployId,
}: Pick<DeployedOutcome, "skillName" | "gitSha" | "deployId">): string {
  return (
    "⚠️ This deploy asks for more than one message can show, so it has no Approve here. " +
    `Read skills/${skillName}/SKILL.md at ${shortSha(gitSha)}, then run ` +
    `\`cogmo skills approve ${deployId}\` or \`cogmo skills deny ${deployId}\`.`
  );
}

/** Whether its message shows a deploy whole, and so may offer its approval. */
export function showsDeployWhole(outcome: SkillDeployOutcome): boolean {
  const text = deployOutcomeText(outcome);
  return fitTelegramMessage(text) === text;
}

function deployOutcomeKeyboard(
  outcome: SkillDeployOutcome,
): SkillsInlineKeyboardMarkup | undefined {
  return match(outcome)
    .with({ status: "live" }, (live) =>
      buildSkillsLiveKeyboard({
        skillId: live.skillId,
        // Roll back on an edit restores the version it replaced; a first
        // deploy, or one that put its own version back live, has none.
        rollbackDeployId: replaced(live) === null ? null : live.deployId,
      }),
    )
    .with({ status: "pending_approval" }, (pending) =>
      buildSkillsApprovalKeyboard(pending.deployId),
    )
    .with({ status: "rejected" }, () => undefined)
    .exhaustive();
}

type SkillDeployOutcomeSendMessage = (
  chatId: number,
  text: string,
  opts: { reply_markup?: SkillsInlineKeyboardMarkup },
) => Promise<unknown>;

/** What a log line names the outcome by: its deploy, or the task whose register it rejected. */
function outcomeIds(outcome: SkillDeployOutcome): { deployId: string } | { taskId: string } {
  return match(outcome)
    .with({ status: "live" }, { status: "pending_approval" }, ({ deployId }) => ({ deployId }))
    .with({ status: "rejected" }, ({ taskId }) => ({ taskId }))
    .exhaustive();
}

/**
 * The Telegram adapter's `post_skill_deploy_outcome` action: the outcome,
 * posted to the session's chat, with Disable on a live deploy and Approve /
 * Deny on a pending one, unless its text had to be cut. A failed send is
 * logged and returns `post_failed`, never a throw: `/skills` lists a deploy,
 * and the CLI approves a pending one (`cogmo skills approve <id>`). A
 * rejection is listed nowhere.
 */
export async function postSkillDeployOutcome(args: {
  action: PostSkillDeployOutcome;
  sendMessage: SkillDeployOutcomeSendMessage;
}): Promise<ChannelActionOutcomes["post_skill_deploy_outcome"]> {
  const { platformAddress, outcome } = args.action;
  const full = deployOutcomeText(outcome);
  // Nobody approves permissions the message had to leave out; the approval checks it too.
  const unapprovable = outcome.status === "pending_approval" && !showsDeployWhole(outcome);
  const text = fitTelegramMessage(unapprovable ? `${tooLongToApprove(outcome)}\n\n${full}` : full);
  const keyboard = unapprovable ? undefined : deployOutcomeKeyboard(outcome);
  try {
    await args.sendMessage(
      Number(platformAddress),
      text,
      keyboard ? { reply_markup: keyboard } : {},
    );
    return "posted";
  } catch (err) {
    logger.warn(
      { err: loggableError(err), status: outcome.status, ...outcomeIds(outcome) },
      "telegram: failed to post a skill deploy outcome",
    );
    return "post_failed";
  }
}
