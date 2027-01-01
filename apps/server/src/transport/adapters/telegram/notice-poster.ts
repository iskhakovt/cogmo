import { GrammyError } from "grammy";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { splitTelegramMessages } from "./message-limit.js";

/**
 * The Telegram adapter's `post_notice` action: the text whole, as plain text.
 * It failed only where Telegram refused the first part; an error without that
 * answer leaves open whether the chat has it.
 */
export async function postNotice(args: {
  action: Extract<ChannelAction, { kind: "post_notice" }>;
  sendMessage: (chatId: number, text: string) => Promise<unknown>;
}): Promise<ChannelActionOutcomes["post_notice"]> {
  const { platformAddress, text } = args.action;
  let sent = 0;
  try {
    for (const part of splitTelegramMessages(text.split("\n"))) {
      await args.sendMessage(Number(platformAddress), part);
      sent += 1;
    }
    return "posted";
  } catch (err) {
    logger.warn({ err: loggableError(err) }, "telegram: failed to post a notice");
    const refused = err instanceof GrammyError && err.error_code < 500;
    return refused && sent === 0 ? "post_failed" : "post_unknown";
  }
}
