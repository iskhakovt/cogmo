import { match } from "ts-pattern";
import type { Question } from "../../agent/question.js";
import type { SkillRiskReason } from "../risk-reasons.js";
import { deployCode } from "./deploy-code.js";
import { describeSecret, replacedGitSha } from "./deploy-facts.js";
import type { DeployOutcome } from "./load-deploy-outcome.js";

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
 * A deploy's message and its buttons (design/skills-deploy.md → Notifications
 * and undo): Approve and Deny on a pending one; Disable on a live one, and
 * Roll back where it replaced another version, which a tap restores.
 */
export function deployQuestion(outcome: DeployOutcome): Question {
  const { deployId, skillId } = outcome;
  return {
    text: deployText(outcome),
    buttons: match(outcome.status)
      .with("pending_approval", () => [
        { label: "✅ Approve", code: deployCode(deployId, "approve") },
        denyButton(deployId),
      ])
      .with("live", () => [
        { label: "🚫 Disable", code: deployCode(skillId, "disable") },
        ...(replaced(outcome) === null
          ? []
          : [{ label: "↩️ Roll back", code: deployCode(deployId, "rollback") }]),
      ])
      .exhaustive(),
  };
}

/** A pending deploy whose version doesn't read: nothing to show, so nothing to approve. */
export function unreadableDeployQuestion({
  skillName,
  deployId,
  gitSha,
}: Pick<DeployOutcome, "skillName" | "deployId" | "gitSha">): Question {
  return {
    text: `🛡️ Skill deploy awaiting approval: ${skillName}\nCommit: ${shortSha(gitSha)}\nThis version couldn't be read, so it can't be approved here. Deny turns it down.`,
    buttons: [denyButton(deployId)],
  };
}

function denyButton(deployId: string): Question["buttons"][number] {
  return { label: "❌ Deny", code: deployCode(deployId, "deny") };
}

/** A section with nothing to say is left out. */
function deployText(outcome: DeployOutcome): string {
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
    .exhaustive();
}

/** The reasons, effects, hosts, secrets, dependencies and schedule, one line each when present. */
function factLines({ riskTier, facts }: DeployOutcome, runsAs: string): string[] {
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
function replaced({ gitSha, facts }: DeployOutcome): string | null {
  return replacedGitSha({ gitSha, priorGitSha: facts.priorGitSha });
}

function listOrNone(items: readonly string[]): string {
  return items.length > 0 ? items.join(", ") : "none";
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}
