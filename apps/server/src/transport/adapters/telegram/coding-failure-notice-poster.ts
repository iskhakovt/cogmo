import { fitTaskFailure } from "../../../agent/coding/task-failure.js";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { fitTelegramMessage, TELEGRAM_MAX_MESSAGE_LENGTH } from "./message-limit.js";

type PostCodingFailure = Extract<ChannelAction, { kind: "post_coding_failure" }>;

/**
 * The notice as one message: the failure as `describeTaskFailure` words it,
 * its detail fitted to Telegram's limit (a refusal's findings cut at a
 * finding boundary with a count of the rest, any other detail kept from its
 * end), then the pushed branch if there is one, which a stale base's detail tells the owner
 * what to do with. Plain text: details quote author-controlled code, and a
 * Markdown parse failure would 400 the whole send.
 */
function failureNoticeText(
  notice: Pick<PostCodingFailure, "reason" | "detail" | "branch">,
): string {
  const mark = "❌ ";
  const branch = notice.branch === null ? "" : `\nBranch: ${notice.branch}`;
  const failure = fitTaskFailure(notice, TELEGRAM_MAX_MESSAGE_LENGTH - mark.length - branch.length);
  return fitTelegramMessage(`${mark}${failure}${branch}`);
}

type CodingFailureSendMessage = (chatId: number, text: string) => Promise<unknown>;

/**
 * The Telegram adapter's `post_coding_failure` action: the notice, posted to
 * the session's chat. A failed send is logged and returns `post_failed`, never
 * a throw; the task row keeps the reason and detail.
 */
export async function postCodingFailure(args: {
  action: PostCodingFailure;
  sendMessage: CodingFailureSendMessage;
}): Promise<ChannelActionOutcomes["post_coding_failure"]> {
  const { action, sendMessage } = args;
  const text = failureNoticeText(action);
  try {
    await sendMessage(Number(action.platformAddress), text);
    return "posted";
  } catch (err) {
    logger.warn(
      { err: loggableError(err), taskId: action.taskId, reason: action.reason },
      "telegram: failed to post a coding task's failure notice",
    );
    return "post_failed";
  }
}
