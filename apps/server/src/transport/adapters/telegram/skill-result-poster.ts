import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { fitTelegramMessage } from "./message-limit.js";

type PostSkillResult = Extract<ChannelAction, { kind: "post_skill_result" }>;

/** Invisible, and never wraps a line: what stands between a `/` and the word a client would make a command of. */
const WORD_JOINER = "\u2060";

/** `text` in which Telegram sees no `/command`, which a tap would send as the user's own message. */
function withoutCommands(text: string): string {
  return text.replace(/(?<![\w/])\/(?=\w)/g, `/${WORD_JOINER}`);
}

/**
 * The Telegram adapter's `post_skill_result` action: the result as one plain
 * message, cut to Telegram's limit, with no parse mode and no tappable
 * command, since the text is from outside. A failed send is logged and returns
 * `post_failed`, never a throw; the run keeps its output.
 */
export async function postSkillResult(args: {
  action: PostSkillResult;
  sendMessage: (chatId: number, text: string) => Promise<unknown>;
}): Promise<ChannelActionOutcomes["post_skill_result"]> {
  const { action, sendMessage } = args;
  try {
    await sendMessage(
      Number(action.platformAddress),
      fitTelegramMessage(withoutCommands(action.text)),
    );
    return "posted";
  } catch (err) {
    logger.warn(
      { err: loggableError(err), skillRunMessageId: action.messageId },
      "telegram: failed to post a scheduled skill's result",
    );
    return "post_failed";
  }
}
