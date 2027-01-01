import { match } from "ts-pattern";
import { fitFindings } from "../../agent/coding/presubmit-findings.js";
import { fitTail, fitTaskFailure } from "../../agent/coding/task-failure.js";
import type { CodingTaskFailureReason } from "../../agent/coding/types.js";
import type { Question } from "../../agent/question.js";
import { fitTo } from "../../util/string.js";
import type { SkillDraftBlockedReason } from "../store/drafts.js";
import { type DraftCardTap, draftButtons } from "./draft-keyboard.js";
import type { SkillSpec } from "./spec.js";
import { specPermissionsLength } from "./spec-permissions.js";

/** What a draft asks its owner while it is parked (design/skill-drafts.md → What the user sees). */
interface ParkedDraft extends Pick<DraftCardTap, "draftId" | "parkSeq"> {
  skillName: string;
}

type SpecField = SkillSpec["inputs"][number];

/** The whole spec and everything the skill may touch, a line each (`specPermissions`). */
export function specCard(
  { skillName, ...park }: ParkedDraft,
  spec: SkillSpec,
  permissions: readonly string[],
): Question {
  return {
    text: [specProse(skillName, spec), "", ...permissionLines(permissions)].join("\n"),
    buttons: draftButtons(park, ["approve", "abandon"]),
  };
}

function specProse(skillName: string, spec: SkillSpec): string {
  return [
    `📝 New skill: ${skillName}`,
    spec.manifest.description,
    "",
    spec.behaviour,
    "",
    ...fieldLines("Inputs", spec.inputs),
    ...fieldLines("Outputs", spec.outputs),
    "Examples:",
    ...spec.examples.map(({ input, expected }) => `• ${JSON.stringify(input)} → ${expected}`),
  ].join("\n");
}

function permissionLines(permissions: readonly string[]): string[] {
  return [
    "What it may touch:",
    ...permissions,
    "",
    "Approve has it written. To change something, say what.",
  ];
}

/** What one message held when a spec's card was cut to fit it. */
const CUT_ABOVE = 4096;

/**
 * Whether a card of 4.1.0 or before may have left out some of `spec`. Its
 * permissions depended on the deployment as it was posted, so at their longest.
 */
export function mayHaveBeenCut(skillName: string, spec: SkillSpec): boolean {
  const around = permissionLines([""]).join("\n").length + "\n\n".length;
  const permissions = specPermissionsLength(spec.manifest);
  return specProse(skillName, spec).length + around + permissions > CUT_ABOVE;
}

function fieldLines(label: string, fields: readonly SpecField[]): string[] {
  return fields.length === 0
    ? [`${label}: none`]
    : [
        `${label}:`,
        ...fields.map(
          ({ name, type, description, required }) =>
            `• ${name} (${type}${required ? "" : ", optional"}): ${description}`,
        ),
      ];
}

/** Why a draft stopped. */
export interface StuckDraft {
  reason: SkillDraftBlockedReason;
  /** What refused the code, for a reason that has findings. */
  findings: readonly string[];
  /** How the coding task ended, for a reason that is the task's. */
  taskFailure: { reason: CodingTaskFailureReason; detail: string | null } | null;
  canRetry: boolean;
}

/** What stopped the draft; Retry only where trying again can help. */
export function stuckCard({ skillName, ...park }: ParkedDraft, stuck: StuckDraft): Question {
  return {
    text: stuckText(skillName, stuck),
    buttons: draftButtons(park, stuck.canRetry ? ["retry", "abandon"] : ["abandon"]),
  };
}

/** One message in any channel: output quoted here is a hint, and nothing is approved by it. */
const STUCK_MAX_CHARS = 4096;

/** Why the draft stopped, and what the owner can do about it. */
function stuckText(skillName: string, card: StuckDraft): string {
  const head = `⏸️ Skill ${skillName}: `;
  const room = STUCK_MAX_CHARS - head.length;
  const why = match(card.reason)
    .with("checks_refused", () => {
      const lead = "its checks don't pass.\n";
      const tail = "\n\nRetry has the author fix this.";
      const left = room - lead.length - tail.length;
      const [only, ...others] = card.findings;
      // One finding is a command's whole output, which says what failed at its end.
      const findings =
        only !== undefined && others.length === 0
          ? fitTail(only, left)
          : fitFindings(card.findings, (text) => text.length <= left);
      return `${lead}${findings}${tail}`;
    })
    .with("task_failed", () => {
      const lead = "writing it failed.\n";
      const tail = "\n\nRetry starts another try from what is written.";
      return card.taskFailure === null
        ? `${lead.trimEnd()}${tail}`
        : `${lead}${fitTaskFailure(card.taskFailure, room - lead.length - tail.length)}${tail}`;
    })
    .with("task_cancelled", () => "its coding task was cancelled. Retry starts another.")
    .with(
      "main_moved",
      () =>
        "the skill library changed while it was written. Retry moves it onto the current version.",
    )
    .with(
      "denied",
      () =>
        "you turned this version down. Its code is kept: say what to change, or Retry for another try at the same spec.",
    )
    .with(
      "repo_unconfigured",
      () => "the skills repository isn't set up for coding tasks. Set it up, then Retry.",
    )
    .with(
      "sandbox_unavailable",
      () => "no sandbox is configured to write it in. Configure one, then Retry.",
    )
    .with("commit_unavailable", () => "the code it wrote couldn't be fetched. Retry fetches again.")
    .with(
      "register_unavailable",
      () =>
        "a check couldn't run, or another deploy of this skill waits for approval. Retry checks it again.",
    )
    .with("skill_exists", () => "a skill of this name went live another way. Abandon this draft.")
    .with("internal", () => "something went wrong; the log says what. Retry takes the step again.")
    .exhaustive();
  return fitTo(`${head}${why}`, STUCK_MAX_CHARS);
}
