import {
  buildPipelineActivationKeyboard,
  type PipelineActivationInlineKeyboardMarkup,
} from "../../../agent/pipeline/activation-request.js";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { splitTelegramMessages } from "./message-limit.js";

type PostPipelineActivation = Extract<ChannelAction, { kind: "post_pipeline_activation" }>;

/**
 * The Telegram adapter's `post_pipeline_activation` action: the whole preview
 * as plain text, over as many messages as it takes. The button is under the
 * last, so it is there only once all of the preview is.
 */
export async function postPipelineActivationPreview(args: {
  action: PostPipelineActivation;
  sendMessage: (
    chatId: number,
    text: string,
    opts?: { reply_markup: PipelineActivationInlineKeyboardMarkup },
  ) => Promise<unknown>;
}): Promise<ChannelActionOutcomes["post_pipeline_activation"]> {
  const { platformAddress, definitionId, token, name, version, preview } = args.action;
  const chatId = Number(platformAddress);
  const messages = splitTelegramMessages([
    ...preview.split("\n"),
    "",
    `This is version ${version} of "${name}". Activate it?`,
  ]);
  try {
    for (const [i, text] of messages.entries()) {
      if (i < messages.length - 1) await args.sendMessage(chatId, text);
      else {
        await args.sendMessage(chatId, text, {
          reply_markup: buildPipelineActivationKeyboard({ definitionId, token }),
        });
      }
    }
    return "posted";
  } catch (err) {
    logger.warn(
      { err: loggableError(err), definitionId },
      "telegram: failed to post a pipeline's preview",
    );
    return "post_failed";
  }
}
