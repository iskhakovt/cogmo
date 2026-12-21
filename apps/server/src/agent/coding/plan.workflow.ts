/**
 * `coding-task-start`'s run (design/coding-delegation.md → The workflows):
 * claim the task, then credentials → worktree → image → sandbox → plan
 * session → the plan's hand-off, and the finalized notice after it. Every
 * `RunExit`, and every failure the catch maps, takes the exit: release the
 * sandbox, tear the worktree down, notify the stream. The exit runs in a
 * non-cancellable scope. A failure that reaches the top, other than the
 * workflow's own cancellation, reports as `coding_run_failed` with the phase,
 * for `coding-task-run-failed`.
 */

import {
  ActivityCancellationType,
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  CancelledFailure,
  defineQuery,
  isCancellation,
  log,
  proxyActivities,
  setHandler,
  TemporalFailure,
  TimeoutFailure,
  workflowInfo,
} from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import type { SandboxSessionState } from "../../sandbox/index.js";
import { applicationFailureOf, readActivityFailure } from "../../temporal/activity-failure.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import {
  CODING_RUN_FAILED,
  type CodingRunResult,
  type PLAN_PHASES,
  RECORDED_AT_SOURCE,
  RecordedAtSourceSchema,
  type RunExit,
  type RunFailureCause,
} from "./run-exit.js";
import type { CodingTaskActivities } from "./task-activities.js";

type PlanPhase = (typeof PLAN_PHASES)[number];

/** How the run reached its exit. */
type ExitCause = { kind: "exit"; exit: RunExit } | RunFailureCause;

/** Where the run is, and the sandbox it holds; `exiting` carries why. */
export type PlanRunState =
  | { phase: Exclude<PlanPhase, "exiting">; sandbox: SandboxSessionState | null }
  | { phase: "exiting"; sandbox: SandboxSessionState | null; cause: ExitCause };

export const codingRunStateQuery = defineQuery<PlanRunState>("codingRunState");

const forward = { cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED };

const { claimCodingTask, checkTaskCredentials } = proxyActivities<CodingTaskActivities>({
  ...forward,
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
});

const { parkPlan, notifyPlanFinalized } = proxyActivities<CodingTaskActivities>({
  ...forward,
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 1 },
});

const { allocateTaskWorktree } = proxyActivities<CodingTaskActivities>({
  ...forward,
  startToCloseTimeout: "15m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

const { ensureTaskImage } = proxyActivities<CodingTaskActivities>({
  ...forward,
  startToCloseTimeout: "30m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

const { createTaskSandbox } = proxyActivities<CodingTaskActivities>({
  ...forward,
  startToCloseTimeout: "5m",
  retry: { maximumAttempts: 1 },
});

const { runPlanSession } = proxyActivities<CodingTaskActivities>({
  ...forward,
  startToCloseTimeout: "35m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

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

/** How the forward path ended: the hand-off, or an owned write's exit. */
type Forward = { kind: "parked" } | { kind: "exit"; exit: RunExit };

/** The run's progress, as the forward path reports it. */
interface Progress {
  enter(phase: Exclude<PlanPhase, "exiting" | "planning">): void;
  planning(sandbox: SandboxSessionState): void;
}

export async function codingPlanWorkflow(
  event: FlowEventOf<"coding/task/start">,
): Promise<CodingRunResult> {
  const { taskId } = event.data;
  const { workflowId, runId } = workflowInfo();
  const owner = { taskId, token: `${workflowId}@${runId}` };
  let state: PlanRunState = { phase: "claiming", sandbox: null };
  setHandler(codingRunStateQuery, () => ({ ...state }));
  const progress: Progress = {
    enter: (phase) => {
      state = { phase, sandbox: state.sandbox };
    },
    planning: (sandbox) => {
      state = { phase: "planning", sandbox };
    },
  };

  try {
    const claim = await claimCodingTask({ ...owner, claim: "plan" });
    return await match(claim)
      .returnType<Promise<CodingRunResult>>()
      .with({ kind: "lost" }, async ({ status }) => {
        log.info("plan claim lost", { taskId, status });
        return "skipped";
      })
      .with({ kind: "owned" }, () => run())
      .exhaustive();
  } catch (error) {
    throw reported(error, state.phase);
  }

  /** The forward path, then the hand-off's notice or the exit, once. */
  async function run(): Promise<CodingRunResult> {
    const ended = await forwardOrCause();
    return match(ended)
      .returnType<Promise<CodingRunResult>>()
      .with({ kind: "parked" }, async () => {
        progress.enter("notifying");
        // The task is parked whatever a cancel says: its keyboard is owed.
        await CancellationScope.nonCancellable(() => notifyFinalized(taskId));
        return endUnlessCancelled("awaiting_approval");
      })
      .with({ kind: "exit" }, async ({ cause, from }) => {
        state = { phase: "exiting", sandbox: state.sandbox, cause };
        const result = await CancellationScope.nonCancellable(() => exit(owner, cause, from));
        // A cancel that arrived with a mapped failure, or during the exit.
        return endUnlessCancelled(result);
      })
      .exhaustive();
  }

  /** The run's result, or its own cancellation once its last scope has run. */
  function endUnlessCancelled(result: CodingRunResult): CodingRunResult {
    if (CancellationScope.current().consideredCancelled) {
      throw new CancelledFailure("coding run cancelled");
    }
    return result;
  }

  /** The forward path's end; the catch covers the forward activities only. */
  async function forwardOrCause(): Promise<Ended> {
    try {
      const forward = await plan(owner, progress);
      return match(forward)
        .returnType<Ended>()
        .with({ kind: "parked" }, () => ({ kind: "parked" }))
        .with({ kind: "exit" }, ({ exit }) => ({
          kind: "exit",
          cause: { kind: "exit", exit },
          from: state.phase,
        }))
        .exhaustive();
    } catch (error) {
      return { kind: "exit", cause: causeOf(error), from: state.phase };
    }
  }
}

/** How the forward path ended, with the phase an exit left from. */
type Ended = { kind: "parked" } | { kind: "exit"; cause: ExitCause; from: PlanPhase };

interface RunOwnerIds {
  taskId: string;
  token: string;
}

/** The forward path, from the credentials to the hand-off. */
async function plan(owner: RunOwnerIds, progress: Progress): Promise<Forward> {
  const exited = (exit: RunExit): Forward => ({ kind: "exit", exit });
  progress.enter("checking_credentials");
  const credentials = await checkTaskCredentials(owner);
  if (!credentials.ok) return exited(credentials.error);
  progress.enter("allocating");
  const allocated = await allocateTaskWorktree(owner);
  if (!allocated.ok) return exited(allocated.error);
  progress.enter("pulling_image");
  await ensureTaskImage({ taskId: owner.taskId });
  progress.enter("creating_sandbox");
  const sandbox = await createTaskSandbox(owner);
  if (!sandbox.ok) return exited(sandbox.error);
  progress.planning(sandbox.value);
  const session = await runPlanSession(owner);
  if (!session.ok) return exited(session.error);
  progress.enter("parking");
  const parked = await parkPlan(owner);
  if (!parked.ok) return exited(parked.error);
  return { kind: "parked" };
}

/** The notice after the hand-off: the task is parked, so a failure is logged. */
async function notifyFinalized(taskId: string): Promise<void> {
  try {
    await notifyPlanFinalized({ taskId });
  } catch (error) {
    if (ownCancellation(error)) throw error;
    log.warn("plan finalized notice failed", { taskId });
  }
}

function ownCancellation(error: unknown): boolean {
  return isCancellation(error) && CancellationScope.current().consideredCancelled;
}

/** What reached the catch, as the exit's cause (Failure exits and cleanup). */
function causeOf(error: unknown): ExitCause {
  if (ownCancellation(error)) return { kind: "cancelled" };
  if (!(error instanceof ActivityFailure)) throw error;
  const activity = error.activityType ?? "unknown";
  if (error.cause instanceof TimeoutFailure || error.cause instanceof CancelledFailure) {
    return { kind: "lost", activity };
  }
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

/** What happens to the worktree at the exit (Failure exits and cleanup → Quiescence). */
type WorktreeFate = { kind: "none" } | { kind: "keep"; why: string } | { kind: "tear_down" };

/** The exit (The workflows → `exit`), for a cause the run reached its catch with. */
async function exit(
  owner: RunOwnerIds,
  cause: ExitCause,
  from: PlanPhase,
): Promise<CodingRunResult> {
  const runExit = await match(cause)
    .returnType<Promise<RunExit>>()
    .with({ kind: "exit" }, async ({ exit }) => exit)
    .with({ kind: P.union("lost", "failed", "cancelled") }, (failure) =>
      recordRunFailure({ ...owner, cause: failure }),
    )
    .exhaustive();
  return (
    match({ runExit, from })
      .returnType<Promise<CodingRunResult>>()
      // The hand-off committed and its result was lost: the keyboard is owed.
      .with(
        { runExit: { kind: "left", via: "moved", status: "awaiting_approval" }, from: "parking" },
        async () => {
          await notifyFinalized(owner.taskId);
          return "awaiting_approval";
        },
      )
      .with({ runExit: { kind: "left", via: "moved" } }, async () => "skipped")
      .with({ runExit: { kind: "recorded" } }, () => cleanUp("failed"))
      .with({ runExit: { kind: "left", via: "ended" } }, () => cleanUp("ended"))
      .exhaustive()
  );

  async function cleanUp(notice: "failed" | "ended"): Promise<CodingRunResult> {
    const release = await releaseTaskSandbox({ taskId: owner.taskId, stamp: true });
    const fate = match({ from, cause, release })
      .returnType<WorktreeFate>()
      .with({ from: P.union("claiming", "checking_credentials") }, () => ({ kind: "none" }))
      .with({ cause: { kind: "lost", activity: "allocateTaskWorktree" } }, () => ({
        kind: "keep",
        why: "allocation_lost",
      }))
      .with({ release: "unconfirmed" }, () => ({ kind: "keep", why: "release_unconfirmed" }))
      .with({ release: "removed" }, () => ({ kind: "tear_down" }))
      .exhaustive();
    await match(fate)
      .with({ kind: "none" }, async () => undefined)
      .with({ kind: "keep" }, async ({ why }) => {
        log.warn("plan exit kept the worktree", { taskId: owner.taskId, why });
      })
      .with({ kind: "tear_down" }, async () => {
        await teardownTaskWorktree({ taskId: owner.taskId });
      })
      .exhaustive();
    await notifyCodingStream({ taskId: owner.taskId, notice });
    return notice;
  }
}

/**
 * A failure at the top as the lane reports it: `coding_run_failed` with the
 * phase, non-retryable. The workflow's own cancellation passes; any other
 * throw is a bug, a workflow-task failure.
 */
function reported(error: unknown, phase: PlanPhase): unknown {
  if (ownCancellation(error) || !(error instanceof TemporalFailure)) return error;
  return ApplicationFailure.create({
    type: CODING_RUN_FAILED,
    message: CODING_RUN_FAILED,
    nonRetryable: true,
    details: [{ kind: CODING_RUN_FAILED, phase }],
  });
}
