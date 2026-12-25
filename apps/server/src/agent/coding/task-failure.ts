/**
 * A coding task's failure as its writers record it and its readers show it.
 * A failure is a `TaskFailure`: the `coding_task_failure_reason` the
 * writer's branch stands for, and the text that branch had, masked with
 * `redactSecretsInText` before it is written, since it can carry git or SDK
 * error text.
 */

import { redactSecretsInText } from "../../util/redact-secrets.js";
import type { CodingEvent } from "./backend.js";
import type { CodingTaskFailureReason, TaskFailure } from "./types.js";

/** `failure`, its detail masked. */
export function maskTaskFailure(failure: TaskFailure): TaskFailure {
  return { reason: failure.reason, detail: redactSecretsInText(failure.detail) };
}

/** Longest CLI error text a failure's detail carries. */
const ERROR_TEXT_MAX_CHARS = 500;

/** The failure of a session that ended in an error: its exit code, then the CLI's own words. */
export function cliExitFailure(
  event: Pick<Extract<CodingEvent, { kind: "complete" }>, "exitCode" | "errorText">,
): TaskFailure {
  const exit = `claude exit code ${event.exitCode}`;
  // Masked before the cut, which could otherwise split a secret past recognition.
  const text = redactSecretsInText(event.errorText?.trim() ?? "").slice(0, ERROR_TEXT_MAX_CHARS);
  return { reason: "cli_exit_error", detail: text ? `${exit}: ${text}` : exit };
}

const FAILURE_LABELS: Readonly<Record<CodingTaskFailureReason, string>> = {
  cli_exit_error: "The CLI session failed",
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
