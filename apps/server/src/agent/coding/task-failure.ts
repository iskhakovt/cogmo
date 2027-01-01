/**
 * A coding task's failure as its writers record it and its readers show it.
 * A failure is a `TaskFailure`: the `coding_task_failure_reason` the
 * writer's branch stands for, and the text that branch had, masked with
 * `redactSecretsInText` before it is written, since it can carry git or SDK
 * error text.
 */

import { redactSecretsInText } from "../../util/redact-secrets.js";
import type { CodingEvent } from "./backend.js";
import { fitFindings, splitFindings } from "./presubmit-findings.js";
import type { CodingTaskFailureReason, TaskFailure } from "./types.js";

/** `failure`, its detail masked. */
export function maskTaskFailure(failure: TaskFailure): TaskFailure {
  return { ...failure, detail: redactSecretsInText(failure.detail) };
}

/** Longest CLI error text a failure's detail carries. */
const ERROR_TEXT_MAX_CHARS = 500;

/** How far ahead a usage limit's reset can lie: a day past the longest window, a week. */
const USAGE_RESET_MAX_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * The failure of a session that ended in an error: its exit code, then the
 * CLI's own words; or, when the subscription's usage limit ended it, the reset
 * if it is credible at `now`, then those words.
 */
export function sessionFailure(
  event: Pick<Extract<CodingEvent, { kind: "complete" }>, "exitCode" | "errorText" | "usageLimit">,
  now: Date,
): TaskFailure {
  // Masked before the cut, which could otherwise split a secret past recognition.
  const text = redactSecretsInText(event.errorText?.trim() ?? "").slice(0, ERROR_TEXT_MAX_CHARS);
  if (event.usageLimit !== undefined) {
    const { resetsAt } = event.usageLimit;
    if (resetsAt === null || !isCredibleReset(resetsAt, now)) {
      return { reason: "usage_limited", detail: text };
    }
    const resets = `resets at ${resetsAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    return {
      reason: "usage_limited",
      detail: text ? `${resets}. ${text}` : resets,
      usageResetsAt: resetsAt,
    };
  }
  const exit = `claude exit code ${event.exitCode}`;
  return { reason: "cli_exit_error", detail: text ? `${exit}: ${text}` : exit };
}

/** Ahead of `now`, and by no more than a window can last. An invalid date is neither. */
function isCredibleReset(resetsAt: Date, now: Date): boolean {
  const ahead = resetsAt.getTime() - now.getTime();
  return ahead > 0 && ahead <= USAGE_RESET_MAX_MS;
}

const FAILURE_LABELS: Readonly<Record<CodingTaskFailureReason, string>> = {
  cli_exit_error: "The CLI session failed",
  usage_limited: "The subscription's usage limit was reached",
  no_plan_produced: "The plan session produced no plan",
  claude_auth_failed: "Claude Code authentication failed",
  push_failed: "The push failed",
  branch_conflict: "The push was rejected: branch conflict",
  auth_failed: "The push was rejected: GitHub authentication failed",
  stage_failed: "Preparing the tree for verify failed",
  install_failed: "The install command failed",
  install_unavailable: "The install command could not reach what it downloads",
  verify_failed: "Verify failed",
  verify_timed_out: "Verify timed out",
  presubmit_refused: "The pre-submit refused the skill",
  presubmit_stale_base: "The pre-submit refused a stale base",
  pr_auth_failed: "PR open failed: GitHub authentication failed",
  pr_validation_failed: "PR open failed: GitHub rejected the request",
  pr_open_failed: "PR open failed",
  credentials_unavailable: "Credentials unavailable",
  run_terminated: "The run terminated abnormally",
  cutover_abandoned: "An upgrade or a recovery abandoned the run",
  sandbox_not_released: "The task's container was not released to this run",
  start_emit_failed: "The task could not be started",
  unexpected_error: "Unexpected error",
  user_cancelled: "Cancelled by the user",
  user_requested_revisions: "The user requested revisions",
  unknown: "Unknown failure",
};

/** One line for the user: the reason's label, then the detail where there is one. */
export function describeTaskFailure(failure: TaskFailure): string {
  const label = FAILURE_LABELS[failure.reason];
  return failure.detail === "" ? label : `${label}: ${failure.detail}`;
}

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

/** `failure` as `describeTaskFailure` words it, its detail cut so that the whole fits `room` characters. */
export function fitTaskFailure(
  { reason, detail }: { reason: CodingTaskFailureReason; detail: string | null },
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
