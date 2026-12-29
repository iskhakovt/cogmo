import { fitFindings, splitFindings } from "../../../agent/coding/presubmit-findings.js";
import { describeTaskFailure } from "../../../agent/coding/task-failure.js";
import type { CodingTaskFailureReason } from "../../../agent/coding/types.js";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";
import { fitTelegramMessage, TELEGRAM_MAX_MESSAGE_LENGTH } from "./message-limit.js";

type PostCodingFailure = Extract<ChannelAction, { kind: "post_coding_failure" }>;

/** Whether a reason's detail is register's findings, cut at a finding boundary; any other is text. */
const FINDINGS_DETAIL: Readonly<Record<CodingTaskFailureReason, boolean>> = {
  cli_exit_error: false,
  usage_limited: false,
  no_plan_produced: false,
  claude_auth_failed: false,
  push_failed: false,
  branch_conflict: false,
  auth_failed: false,
  stage_failed: false,
  install_failed: false,
  install_unavailable: false,
  verify_failed: false,
  verify_timed_out: false,
  presubmit_refused: true,
  presubmit_stale_base: false,
  pr_auth_failed: false,
  pr_validation_failed: false,
  pr_open_failed: false,
  credentials_unavailable: false,
  run_terminated: false,
  cutover_abandoned: false,
  sandbox_not_released: false,
  start_emit_failed: false,
  unexpected_error: false,
  user_cancelled: false,
  user_requested_revisions: false,
  unknown: false,
};

/** `detail`'s end within `room` characters: output and errors end where they failed. */
export function fitTail(detail: string, room: number): string {
  if (detail.length <= room) return detail;
  const points = Array.from(detail);
  let kept = "";
  for (let i = points.length - 1; i >= 0; i--) {
    const point = points[i] ?? "";
    if (kept.length + point.length > room - 1) break;
    kept = point + kept;
  }
  return `…${kept}`;
}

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

/** `failure` as `describeTaskFailure` words it, its detail cut so that the whole fits `room` characters. */
export function fitTaskFailure(
  { reason, detail }: Pick<PostCodingFailure, "reason" | "detail">,
  room: number,
): string {
  const full = detail ?? "";
  const text = (fitted: string) => describeTaskFailure({ reason, detail: fitted });
  return text(
    FINDINGS_DETAIL[reason]
      ? fitFindings(splitFindings(full), (fitted) => text(fitted).length <= room)
      : // A one-character detail: an empty one drops the label's separator too.
        fitTail(full, room - (text("x").length - 1)),
  );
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
