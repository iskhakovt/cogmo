import type { Question } from "../../../agent/question.js";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { splitTelegramMessages } from "./message-limit.js";

/** Mutable arrays match grammY's Bot API types. */
export interface SendOptions {
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
  reply_parameters?: { message_id: number };
}

type SendText = (text: string, opts?: SendOptions) => Promise<{ message_id: number }>;

/**
 * The question's text as plain text, over as many messages as it takes. The
 * buttons are under the last, so they are there only once all of the text is.
 * Every later message replies to the first, which names what is asked, since
 * another question's messages can come in between.
 */
export async function sendQuestion(send: SendText, { text, buttons }: Question): Promise<void> {
  const keyboard = {
    reply_markup: {
      inline_keyboard: [buttons.map(({ label, code }) => ({ text: label, callback_data: code }))],
    },
  };
  const [head = text, ...rest] = splitTelegramMessages(text.split("\n"));
  if (rest.length === 0) {
    await send(head, keyboard);
    return;
  }
  const { message_id } = await send(head);
  for (const [i, part] of rest.entries()) {
    await send(part, {
      reply_parameters: { message_id },
      ...(i === rest.length - 1 && keyboard),
    });
  }
}

/**
 * The Telegram adapter's `post_question` action. A failed send is logged by the
 * first button's code, which holds ids only, and returns `post_failed`; what
 * waits on the answer decides what then.
 */
export async function postQuestionMessage(args: {
  action: Extract<ChannelAction, { kind: "post_question" }>;
  sendMessage: (
    chatId: number,
    text: string,
    opts?: SendOptions,
  ) => Promise<{ message_id: number }>;
}): Promise<ChannelActionOutcomes["post_question"]> {
  const { platformAddress, question } = args.action;
  const chatId = Number(platformAddress);
  try {
    await sendQuestion((text, opts) => args.sendMessage(chatId, text, opts), question);
    return "posted";
  } catch (err) {
    logger.warn(
      { err: loggableError(err), code: question.buttons[0]?.code },
      "telegram: failed to post a question",
    );
    return "post_failed";
  }
}
