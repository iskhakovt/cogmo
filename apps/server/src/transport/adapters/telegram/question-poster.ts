import type { Question } from "../../../agent/question.js";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { splitTelegramMessages } from "./message-limit.js";

/** Mutable arrays match grammY's Bot API types. */
interface QuestionKeyboard {
  reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] };
}

type SendText = (text: string, opts?: QuestionKeyboard) => Promise<unknown>;

/**
 * The question's text as plain text, over as many messages as it takes. The
 * buttons are under the last, so they are there only once all of the text is.
 */
export async function sendQuestion(send: SendText, { text, buttons }: Question): Promise<void> {
  const messages = splitTelegramMessages(text.split("\n"));
  for (const message of messages.slice(0, -1)) await send(message);
  await send(messages.at(-1) ?? text, {
    reply_markup: {
      inline_keyboard: [buttons.map(({ label, code }) => ({ text: label, callback_data: code }))],
    },
  });
}

/**
 * The Telegram adapter's `post_question` action. A failed send is logged by the
 * first button's code, which holds ids only, and returns `post_failed`; what
 * waits on the answer decides what then.
 */
export async function postQuestionMessage(args: {
  action: Extract<ChannelAction, { kind: "post_question" }>;
  sendMessage: (chatId: number, text: string, opts?: QuestionKeyboard) => Promise<unknown>;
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
