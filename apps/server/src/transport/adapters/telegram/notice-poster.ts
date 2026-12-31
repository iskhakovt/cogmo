import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { splitTelegramMessages } from "./message-limit.js";

/** The Telegram adapter's `post_notice` action: the text whole, as plain text. */
export async function postNotice(args: {
  action: Extract<ChannelAction, { kind: "post_notice" }>;
  sendMessage: (chatId: number, text: string) => Promise<unknown>;
}): Promise<ChannelActionOutcomes["post_notice"]> {
  const { platformAddress, text } = args.action;
  try {
    for (const part of splitTelegramMessages(text.split("\n"))) {
      await args.sendMessage(Number(platformAddress), part);
    }
    return "posted";
  } catch (err) {
    logger.warn({ err: loggableError(err) }, "telegram: failed to post a notice");
    return "post_failed";
  }
}
