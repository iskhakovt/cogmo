/**
 * The pure decisions `turnWorkflow` makes (design/turn-workflow.md → The
 * workflow): how an iteration's calls run, when a run continues as new, which
 * Fail kind a failure out of attempts is, which kinds owe the failure notice,
 * and what `conversation/degraded` carries. Workflow-safe: the workflow SDK's
 * failure classes, pure helpers and types only.
 */

import { ActivityFailure, isCancellation, TimeoutFailure } from "@temporalio/workflow";
import * as R from "remeda";
import { match } from "ts-pattern";
import { readActivityFailure } from "../../temporal/activity-failure.js";
import type { TurnDegradeReasonValue } from "../store/schema.js";
import type { IterationCall } from "./llm-iteration.js";
import { type TurnFailKind, TurnProviderFailureSchema } from "./turn-activities.js";

/** The iterations one turn runs before the cap's degraded reply: the loop's `DEFAULT_MAX_ITERATIONS`. */
export const MAX_ITERATIONS = 20;

/** The most `toolCall`s one group runs at once. */
export const MAX_PARALLEL_CALLS = 50;

/**
 * The iteration's calls as the groups `runCalls` runs one after another, in
 * position order: consecutive parallel-safe calls share a group, split into
 * groups of at most `maxParallel`; any other call is a group of its own.
 */
export function planCallGroups(
  calls: ReadonlyArray<IterationCall>,
  maxParallel: number,
): ReadonlyArray<ReadonlyArray<IterationCall>> {
  // Runs of consecutive parallel-safe calls; any other call is a run of its own.
  const runs = calls.reduce<IterationCall[][]>((acc, call) => {
    const last = acc.at(-1);
    if (call.parallelSafe && last?.[0]?.parallelSafe === true) last.push(call);
    else acc.push([call]);
    return acc;
  }, []);
  return runs.flatMap((run) => R.chunk(run, maxParallel));
}

/** Where a run stands at an iteration boundary, from `workflowInfo()` and its own loop. */
export interface HistoryPosition {
  continueAsNewSuggested: boolean;
  historyLength: number;
  /** The iteration about to start. */
  iteration: number;
  /** The first iteration this run started: a run never continues as new before its first. */
  firstIteration: number;
}

/**
 * Whether the run continues as new before `iteration` (design/turn-workflow.md
 * → History bound): the server suggests it, or the history has passed
 * `historyLimit` events. A run that has started no iteration yet goes on, so
 * a continued run always makes progress.
 */
export function shouldContinueAsNew(position: HistoryPosition, historyLimit: number): boolean {
  if (position.iteration <= position.firstIteration) return false;
  return position.continueAsNewSuggested || position.historyLength > historyLimit;
}

/**
 * The Fail kind of an activity's failure out of attempts: a timeout is
 * `timed_out`, a provider failure its kind, anything else `internal`. A
 * cancellation, or an error that isn't an activity's failure, is rethrown.
 * A pausing kind fails the turn with its kind.
 */
export function failKindOf(error: unknown): TurnFailKind {
  if (!isCancellation(error) && error instanceof ActivityFailure) {
    if (error.cause instanceof TimeoutFailure) return "timed_out";
  }
  return readActivityFailure(error, TurnProviderFailureSchema).kind;
}

/** Whether a turn failed with `kind` owes the failure notice (design/turn-workflow.md → `turns` kind table). */
export function failureNoticeOwed(kind: TurnFailKind): boolean {
  return match(kind)
    .with(
      "internal",
      "bad_request",
      "auth",
      "billing",
      "provider_unavailable",
      "timed_out",
      "cancelled",
      "terminated",
      () => true,
    )
    .with("abandoned", () => false)
    .exhaustive();
}

/**
 * `conversation/degraded`'s `subtype` and `reason` for a degraded reply: the
 * closed degrade reason, and the classifier's subtype, none at the cap.
 */
export function degradedEventFields(reason: TurnDegradeReasonValue): {
  subtype: Exclude<TurnDegradeReasonValue, "iteration_cap"> | null;
  reason: TurnDegradeReasonValue;
} {
  return match(reason)
    .returnType<{
      subtype: Exclude<TurnDegradeReasonValue, "iteration_cap"> | null;
      reason: TurnDegradeReasonValue;
    }>()
    .with("iteration_cap", () => ({ subtype: null, reason }))
    .with(
      "empty_end_turn",
      "stream_truncation",
      "refusal",
      "context_overflow",
      "max_tokens",
      "stuck_loop",
      "stuck_loop_cumulative",
      (subtype) => ({ subtype, reason }),
    )
    .exhaustive();
}
