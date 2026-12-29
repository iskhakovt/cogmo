import { match } from "ts-pattern";
import { fitFindings } from "../../../agent/coding/presubmit-findings.js";
import { logger } from "../../../logger.js";
import { buildDraftCardKeyboard } from "../../../skills/draft/draft-keyboard.js";
import type { SkillsInlineKeyboardMarkup } from "../../../skills/skills-keyboard.js";
import { loggableError } from "../../../util/loggable-error.js";
import { fitTo } from "../../../util/string.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { fitTail, fitTaskFailure } from "./coding-failure-notice-poster.js";
import { fitTelegramMessage, TELEGRAM_MAX_MESSAGE_LENGTH } from "./message-limit.js";

type PostDraftCard = Extract<ChannelAction, { kind: "post_skill_draft_card" }>;
type SpecCard = Extract<PostDraftCard["card"], { kind: "spec" }>;
type StuckCard = Extract<PostDraftCard["card"], { kind: "stuck" }>;
type SpecField = SpecCard["spec"]["inputs"][number];

/**
 * The spec as its owner approves it. The permissions are whole, since a spec
 * whose don't fit opens no draft; only the prose before them is cut.
 */
function specCardText(skillName: string, { spec, permissions }: SpecCard): string {
  const head = `📝 New skill: ${skillName}\n${spec.manifest.description}\n\n`;
  const tail = [
    "",
    "",
    "What it may touch:",
    ...permissions,
    "",
    "Approve has it written. To change something, say what.",
  ].join("\n");
  const prose = [
    spec.behaviour,
    "",
    ...fieldLines("Inputs", spec.inputs),
    ...fieldLines("Outputs", spec.outputs),
    "Examples:",
    ...spec.examples.map(({ input, expected }) => `• ${JSON.stringify(input)} → ${expected}`),
  ].join("\n");
  return `${head}${fitTo(prose, TELEGRAM_MAX_MESSAGE_LENGTH - head.length - tail.length)}${tail}`;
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

/** Why the draft stopped, and what the owner can do about it. */
function stuckCardText(skillName: string, card: StuckCard): string {
  const head = `⏸️ Skill ${skillName}: `;
  const room = TELEGRAM_MAX_MESSAGE_LENGTH - head.length;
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
  return fitTelegramMessage(`${head}${why}`);
}

/**
 * The Telegram adapter's `post_skill_draft_card` action. Plain text: the spec
 * is the model's and findings quote code, and a Markdown parse failure would
 * 400 the whole send. A failed send is logged and returns `post_failed`; the
 * draft's workflow tries again.
 */
export async function postDraftCardMessage(args: {
  action: PostDraftCard;
  sendMessage: (
    chatId: number,
    text: string,
    opts: { reply_markup: SkillsInlineKeyboardMarkup },
  ) => Promise<unknown>;
}): Promise<ChannelActionOutcomes["post_skill_draft_card"]> {
  const { platformAddress, skillName, card, draftId, parkSeq } = args.action;
  const { text, actions } = match(card)
    .with({ kind: "spec" }, (spec) => ({
      text: specCardText(skillName, spec),
      actions: ["approve", "abandon"] as const,
    }))
    .with({ kind: "stuck" }, (stuck) => ({
      text: stuckCardText(skillName, stuck),
      actions: stuck.canRetry ? (["retry", "abandon"] as const) : (["abandon"] as const),
    }))
    .exhaustive();
  try {
    await args.sendMessage(Number(platformAddress), text, {
      reply_markup: buildDraftCardKeyboard({ draftId, parkSeq }, actions),
    });
    return "posted";
  } catch (err) {
    logger.warn(
      { err: loggableError(err), draftId, card: card.kind },
      "telegram: failed to post a skill draft's card",
    );
    return "post_failed";
  }
}
