/** Inline-keyboard taps: the boundary prompt, `/sessions`, and the plan, pipeline activation, pipeline-gate, skill deploy, skill draft and changed-tool keyboards. */

import type { Bot, Context } from "grammy";
import { PLAN_CALLBACK_REGEX, parsePlanCallback } from "../../../agent/coding/plan-keyboard.js";
import {
  PIPELINE_ACTIVATION_CALLBACK_REGEX,
  parsePipelineActivationTap,
} from "../../../agent/pipeline/activation-request.js";
import {
  PIPELINE_GATE_CALLBACK_REGEX,
  parsePipelineGateCallback,
} from "../../../agent/pipeline/gate-keyboard.js";
import { logger } from "../../../logger.js";
import { MCP_TOOL_CALLBACK_REGEX, parseMcpToolTap } from "../../../mcp/tool-keyboard.js";
import {
  DRAFT_CARD_CALLBACK_REGEX,
  parseDraftCardTap,
} from "../../../skills/draft/draft-keyboard.js";
import {
  parseSkillsDeployCallback,
  SKILLS_DEPLOY_CALLBACK_REGEX,
} from "../../../skills/skills-keyboard.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { Transport } from "../../transport.js";
import {
  handleDraftCardTap,
  handleMcpToolTap,
  handlePipelineActivationTap,
  handlePipelineGateCallback,
  handlePlanCallback,
  handleSkillsDeployCallback,
} from "./commands/keyboard-callbacks.js";
import { toCmdCtx } from "./commands/reply.js";
import { handleResumeCallback } from "./commands/sessions.js";
import { fitTelegramToast } from "./message-limit.js";

/**
 * Regex matched against `callback_data` for boundary prompt taps. UUIDv7
 * format (`[0-9a-f-]{36}`) keeps the pattern unambiguous against other
 * `…:…` callback shapes (`resume:`, `plan:`, `pipe:`, `skill:`, `mcp:`).
 *
 * **Budget:** Telegram caps `callback_data` at 64 bytes. The longest shape
 * here is `boundary:<36-char-uuid>:resume` = 51 bytes, leaving ~13 bytes
 * of headroom. Adding a third cofactor (e.g. a profile id) would blow the
 * cap; truncate the boundary id to its UUIDv7 timestamp prefix or move to
 * a callback-id table before extending this shape.
 */
const BOUNDARY_CALLBACK_REGEX = /^boundary:([0-9a-f-]{36}):(resume|fresh)$/;

/**
 * An empty keyboard, which Telegram reads as "remove the existing one".
 * grammY's strict-optional types reject `reply_markup: undefined`.
 */
function clearedKeyboard(): { inline_keyboard: [] } {
  return { inline_keyboard: [] };
}

/**
 * Edit the message whose button was tapped. Telegram answers a no-op edit
 * (a double tap, a replayed callback) with 400 "message is not modified",
 * which is ignored; any other failure (e.g. the user deleted the message)
 * is logged and must not block the rest of the tap's outcome.
 */
async function editTappedMessage(edit: () => Promise<unknown>, what: string): Promise<void> {
  try {
    await edit();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (!msg.includes("message is not modified")) {
      logger.warn({ err: loggableError(err) }, `telegram: failed to ${what}`);
    }
  }
}

/**
 * Answer the tap with `text` as its toast, cut to Telegram's cap: an answer
 * over it fails, and a refusal that keeps the keyboard has no other feedback.
 */
async function answerTap(ctx: Pick<Context, "answerCallbackQuery">, text: string): Promise<void> {
  await ctx.answerCallbackQuery({ text: fitTelegramToast(text) });
}

export function registerCallbackQueries(bot: Bot, transport: Transport): void {
  // Boundary prompt taps — callback_data = "boundary:<boundaryId>:<resume|fresh>"
  bot.callbackQuery(BOUNDARY_CALLBACK_REGEX, async (ctx) => {
    const boundaryId = ctx.match?.[1];
    const action = ctx.match?.[2];
    if (!boundaryId || !action) return;

    const isResume = action === "resume";
    const result = await transport.boundary.resolve({
      boundaryId,
      choice: isResume ? { kind: "resume-prior" } : { kind: "fresh" },
      reason: isResume ? "user_resume" : "user_fresh",
    });

    // Drop the keyboard so the buttons can't be tapped twice. Same pattern
    // as the plan / pipeline-gate / skill deploy callback handlers.
    await editTappedMessage(
      () => ctx.editMessageReplyMarkup({ reply_markup: clearedKeyboard() }),
      "clear boundary keyboard",
    );

    if (result.isErr()) {
      const code = result.error.code;
      const toast = code === "boundary_not_found" ? "Already resolved" : "Resolution failed";
      await answerTap(ctx, toast);
      return;
    }

    await answerTap(ctx, isResume ? "Picking up where we left off." : "Starting fresh.");
  });

  // Inline keyboard taps from /sessions list — callback_data = "resume:<alias|conversationId>"
  bot.callbackQuery(/^resume:(.+)$/, async (ctx) => {
    const target = ctx.match?.[1];
    if (!target) return;
    await handleResumeCallback(transport, toCmdCtx(ctx, ""), target);
    await ctx.answerCallbackQuery();
  });

  // Plan keyboard: Approve / Revise / Cancel — callback_data = "plan:<taskId>:<action>"
  bot.callbackQuery(PLAN_CALLBACK_REGEX, async (ctx) => {
    const data = ctx.callbackQuery?.data;
    const fromId = ctx.from?.id;
    if (!data || fromId === undefined) return;
    const parsed = parsePlanCallback(data);
    if (!parsed) return;

    const outcome = await handlePlanCallback(transport, parsed, String(fromId));

    // Edit the original plan message: replace its body with the outcome
    // text and clear the keyboard so the buttons don't linger after the tap.
    await editTappedMessage(
      () => ctx.editMessageText(outcome.editText, { reply_markup: clearedKeyboard() }),
      "edit plan message",
    );
    if (outcome.followUp) {
      await ctx.reply(outcome.followUp);
    }
    await answerTap(ctx, outcome.toast);
  });

  // Pipeline gate keyboard: Approve / Cancel — callback_data = "pipe2:<runId>:<action>:<token>",
  // or "pipe:" on a keyboard whose token names its stage by slug
  bot.callbackQuery(PIPELINE_GATE_CALLBACK_REGEX, async (ctx) => {
    const data = ctx.callbackQuery?.data;
    const fromId = ctx.from?.id;
    if (!data || fromId === undefined) return;
    const parsed = parsePipelineGateCallback(data);
    if (!parsed) return;

    const outcome = await handlePipelineGateCallback(transport, parsed, String(fromId));
    if (outcome.clearKeyboard) {
      await editTappedMessage(
        () => ctx.editMessageText(outcome.editText, { reply_markup: clearedKeyboard() }),
        "edit pipeline gate message",
      );
    }
    await answerTap(ctx, outcome.toast);
  });

  // Activate, under a pipeline's preview — callback_data = "pipeact:<definitionId>:<token>"
  bot.callbackQuery(PIPELINE_ACTIVATION_CALLBACK_REGEX, async (ctx) => {
    const data = ctx.callbackQuery?.data;
    const fromId = ctx.from?.id;
    if (!data || fromId === undefined) return;
    const tap = parsePipelineActivationTap(data);
    if (!tap) return;

    const outcome = await handlePipelineActivationTap(transport, tap, String(fromId));
    if (outcome.clearKeyboard) {
      // The button alone goes: the message holds the end of the preview.
      await editTappedMessage(
        () => ctx.editMessageReplyMarkup({ reply_markup: clearedKeyboard() }),
        "clear pipeline activation button",
      );
      await ctx.reply(outcome.text);
    }
    await answerTap(ctx, outcome.text);
  });

  // Skill deploy keyboards: Approve / Deny on a pending deploy, Disable and
  // Roll back on a live one — callback_data = "skill:<pendingId>:<approve|deny>",
  // "skill:<skillId>:disable" or "skill:<deployId>:rollback"
  bot.callbackQuery(SKILLS_DEPLOY_CALLBACK_REGEX, async (ctx) => {
    const data = ctx.callbackQuery?.data;
    const fromId = ctx.from?.id;
    if (!data || fromId === undefined) return;
    const parsed = parseSkillsDeployCallback(data);
    if (!parsed) return;
    const chatId = ctx.chat?.id;
    if (chatId === undefined) {
      // No chat, no conversation to act from; answer so the button stops spinning.
      await answerTap(ctx, "Open this message in its chat.");
      return;
    }

    const outcome = await handleSkillsDeployCallback(
      transport,
      parsed,
      String(fromId),
      String(chatId),
    );
    if (outcome.clearKeyboard) {
      await editTappedMessage(
        () => ctx.editMessageText(outcome.editText, { reply_markup: clearedKeyboard() }),
        "edit skill deploy message",
      );
    }
    await answerTap(ctx, outcome.toast);
  });

  // What changed in an MCP tool — callback_data = "mcp:<pinId>:<definition>"
  bot.callbackQuery(MCP_TOOL_CALLBACK_REGEX, async (ctx) => {
    const tap = parseMcpToolTap(ctx.callbackQuery.data);
    if (!tap) return;

    const outcome = await handleMcpToolTap(transport, tap, String(ctx.from.id));
    if (outcome.clearKeyboard) {
      await editTappedMessage(
        () => ctx.editMessageReplyMarkup({ reply_markup: clearedKeyboard() }),
        "clear MCP tool keyboard",
      );
    }
    await answerTap(ctx, outcome.toast);
    if (outcome.clearKeyboard) await ctx.reply(outcome.toast);
  });

  // A skill draft's cards — callback_data = "draft:<draftId>:<approve|retry|abandon>:<parkSeq>"
  bot.callbackQuery(DRAFT_CARD_CALLBACK_REGEX, async (ctx) => {
    const data = ctx.callbackQuery?.data;
    const fromId = ctx.from?.id;
    if (!data || fromId === undefined) return;
    const tap = parseDraftCardTap(data);
    if (!tap) return;

    const outcome = await handleDraftCardTap(transport, tap, String(fromId));
    if (outcome.clearKeyboard) {
      await editTappedMessage(
        () => ctx.editMessageText(outcome.editText, { reply_markup: clearedKeyboard() }),
        "edit skill draft card",
      );
    }
    await answerTap(ctx, outcome.toast);
  });
}
