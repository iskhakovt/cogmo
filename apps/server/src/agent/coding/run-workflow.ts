/**
 * What the coding runs' workflows share (design/coding-delegation.md → The
 * workflows, Failure exits and cleanup): the run's state, the catch's causes,
 * the exit's activities, and the failure a run reports to the lane.
 * Workflow code: it imports only the workflow-safe packages and types.
 */

import {
  ActivityCancellationType,
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  CancelledFailure,
  isCancellation,
  log,
  proxyActivities,
  TemporalFailure,
  TimeoutFailure,
} from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import type { SandboxSessionState } from "../../sandbox/index.js";
import { applicationFailureOf, readActivityFailure } from "../../temporal/activity-failure.js";
import type { RunOwner } from "./fail-owned-task.js";
import type { NotifyCodingStreamArgs } from "./notify-coding-stream.js";
import {
  CODING_RUN_FAILED,
  RECORDED_AT_SOURCE,
  RecordedAtSourceSchema,
  type RunExit,
  type RunFailureCause,
} from "./run-exit.js";
import type { CodingTaskActivities } from "./task-activities.js";

/** How the run reached its exit. */
export type ExitCause = { kind: "exit"; exit: RunExit } | RunFailureCause;

/** Where a run is, and the sandbox it holds; `exiting` carries why. */
export type RunState<Phase extends string> =
  | { phase: Exclude<Phase, "exiting">; sandbox: SandboxSessionState | null }
  | { phase: "exiting"; sandbox: SandboxSessionState | null; cause: ExitCause };

/** Every forward activity's options: a cancel settles once the activity acknowledges it. */
export const FORWARD = { cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED };

/**
 * A hand-on write's options: a short transaction, safe to repeat under the
 * run's token. The waits between the attempts add up to 15 s.
 */
export const HAND_ON_WRITE = {
  ...FORWARD,
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", backoffCoefficient: 2, maximumAttempts: 5 },
} as const;

const { recordRunFailure, notifyCodingStream } = proxyActivities<CodingTaskActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
});

const { releaseTaskSandbox } = proxyActivities<CodingTaskActivities>({
  startToCloseTimeout: "2m",
  retry: { maximumAttempts: 3 },
});

const { teardownTaskWorktree } = proxyActivities<CodingTaskActivities>({
  startToCloseTimeout: "30m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 3 },
});

export { notifyCodingStream, releaseTaskSandbox };

/** Whether `error` is the workflow's own cancellation, not an activity's. */
export function ownCancellation(error: unknown): boolean {
  return isCancellation(error) && CancellationScope.current().consideredCancelled;
}

/** The run's result, or its own cancellation once its last scope has run. */
export function endUnlessCancelled<R>(result: R): R {
  if (CancellationScope.current().consideredCancelled) {
    throw new CancelledFailure("coding run cancelled");
  }
  return result;
}

/** The type the SDK's core gives the failure of an activity that a worker shutdown cancelled. */
const WORKER_SHUTDOWN = "WorkerShutdown";

/** Whether the activity ended before it could report: timed out, cancelled, or stopped by a worker shutdown. */
function wasLost({ cause }: ActivityFailure): boolean {
  return (
    cause instanceof TimeoutFailure ||
    cause instanceof CancelledFailure ||
    (cause instanceof ApplicationFailure && cause.type === WORKER_SHUTDOWN)
  );
}

/** What reached the catch, as the exit's cause (Failure exits and cleanup). */
export function causeOf(error: unknown): ExitCause {
  if (ownCancellation(error)) return { kind: "cancelled" };
  if (!(error instanceof ActivityFailure)) throw error;
  const activity = error.activityType ?? "unknown";
  if (wasLost(error)) return { kind: "lost", activity };
  return match(readActivityFailure(error, RecordedAtSourceSchema))
    .returnType<ExitCause>()
    .with({ kind: RECORDED_AT_SOURCE }, ({ exit }) => ({ kind: "exit", exit }))
    .with({ kind: "internal" }, () => ({
      kind: "failed",
      activity,
      type: applicationFailureOf(error)?.type ?? "unknown",
    }))
    .exhaustive();
}

/** The exit's first step: the exit an activity reported, or the catch's cause recorded. */
export async function exitOf(owner: RunOwner, cause: ExitCause): Promise<RunExit> {
  return match(cause)
    .returnType<Promise<RunExit>>()
    .with({ kind: "exit" }, async ({ exit }) => exit)
    .with({ kind: P.union("lost", "failed", "cancelled") }, (failure) =>
      recordRunFailure({ ...owner, cause: failure }),
    )
    .exhaustive();
}

/** What happens to the worktree at the exit (Failure exits and cleanup → Quiescence). */
export type WorktreeFate = { kind: "none" } | { kind: "keep"; why: string } | { kind: "tear_down" };

/** The worktree's fate carried out; a kept tree is logged with why. */
export async function settleWorktree(taskId: string, fate: WorktreeFate): Promise<void> {
  await match(fate)
    .with({ kind: "none" }, async () => undefined)
    .with({ kind: "keep" }, async ({ why }) => {
      log.warn("coding run exit kept the worktree", { taskId, why });
    })
    .with({ kind: "tear_down" }, async () => {
      await teardownTaskWorktree({ taskId });
    })
    .exhaustive();
}

/** A notice after a hand-off: the task is parked, so a failure is logged. */
export async function notifyAfterHandOff(
  notify: () => Promise<void>,
  ids: { taskId: string; notice: NotifyCodingStreamArgs["notice"] | "plan_finalized" },
): Promise<void> {
  try {
    await notify();
  } catch (error) {
    if (ownCancellation(error)) throw error;
    log.warn("coding hand-off notice failed", ids);
  }
}

/**
 * A failure at the top as the lane reports it: `coding_run_failed` with the
 * phase, non-retryable. The workflow's own cancellation passes; any other
 * throw is a bug, a workflow-task failure.
 */
export function reported(error: unknown, phase: string): unknown {
  if (ownCancellation(error) || !(error instanceof TemporalFailure)) return error;
  return ApplicationFailure.create({
    type: CODING_RUN_FAILED,
    message: CODING_RUN_FAILED,
    nonRetryable: true,
    details: [{ kind: CODING_RUN_FAILED, phase }],
  });
}
