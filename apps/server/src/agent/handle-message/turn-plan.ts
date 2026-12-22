/**
 * The pure decisions `turnWorkflow` makes (design/turn-workflow.md → The
 * workflow): how an iteration's calls run, when a run continues as new, which
 * Fail kind a failure out of attempts is and whether it pauses, and what
 * `conversation/degraded` carries. Workflow-safe: the workflow SDK's failure
 * classes, pure helpers and types only.
 */

import { TimeoutFailure } from "@temporalio/workflow";
import * as R from "remeda";
import { match } from "ts-pattern";
import {
  activityCauseOf,
  readActivityFailure,
  rethrowUnlessActivityFailure,
} from "../../temporal/activity-failure.js";
import type { TurnDegradeReasonValue } from "../store/schema.js";
import type { IterationCall } from "./llm-iteration.js";
import {
  type TurnFailKind,
  type TurnPauseReason,
  TurnProviderFailureSchema,
} from "./turn-activities.js";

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

/** Where a run stands at a continue-as-new point, from `workflowInfo()` and its own progress. */
export interface HistoryPosition {
  continueAsNewSuggested: boolean;
  historyLength: number;
  /**
   * Whether this run has moved the turn on: started an iteration past its
   * first, or resumed a pause. A run never continues as new before it has.
   */
  progressed: boolean;
}

/**
 * Whether the run continues as new at an iteration boundary or a resume
 * (design/turn-workflow.md → History bound): the server suggests it, or the
 * history has passed `historyLimit` events. A run that has made no progress
 * yet goes on, so a continued run always makes progress.
 */
export function shouldContinueAsNew(position: HistoryPosition, historyLimit: number): boolean {
  if (!position.progressed) return false;
  return position.continueAsNewSuggested || position.historyLength > historyLimit;
}

/**
 * The Fail kind of an activity's failure out of attempts: a timeout is
 * `timed_out`, a provider failure its kind, anything else `internal`. A
 * cancellation, or an error that isn't an activity's failure, is rethrown.
 * Only `prepareTurn` and `llmIteration` throw a provider failure, so out of
 * any other activity the kind is `timed_out` or `internal`.
 */
export function failKindOf(error: unknown): TurnFailKind {
  rethrowUnlessActivityFailure(error);
  if (activityCauseOf(error) instanceof TimeoutFailure) return "timed_out";
  return readActivityFailure(error, TurnProviderFailureSchema).kind;
}

/**
 * Whether a Fail kind pauses the turn when `prepareTurn` or `llmIteration`
 * runs out of attempts with it (design/turn-workflow.md → Shape): `auth`,
 * `billing`, `provider_unavailable` and `timed_out`.
 */
export function isPausing(kind: TurnFailKind): kind is TurnPauseReason {
  return match(kind)
    .with("auth", "billing", "provider_unavailable", "timed_out", () => true)
    .with(
      "internal",
      "abandoned",
      "bad_request",
      "cancelled",
      "terminated",
      "operator",
      () => false,
    )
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
