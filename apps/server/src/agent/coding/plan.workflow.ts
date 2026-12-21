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
import { match } from "ts-pattern";
import type { SandboxSessionState } from "../../sandbox/index.js";
import { applicationFailureOf } from "../../temporal/activity-failure.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { Gate } from "./plan-gate-stage.js";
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
type Forward = { kind: "parked"; gate: Gate } | { kind: "exit"; exit: RunExit };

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
    if (claim.kind === "lost") {
      log.info("plan claim lost", { taskId, status: claim.status });
      return "skipped";
    }
    try {
      const forward = await plan(owner, progress);
      if (forward.kind === "exit") {
        return await exitAt(owner, { kind: "exit", exit: forward.exit }, state.phase);
      }
      progress.enter("notifying");
      await notifyFinalized(taskId, forward.gate !== "human_tap");
      return "awaiting_approval";
    } catch (error) {
      const cause = causeOf(error);
      const result = await exitAt(owner, cause, state.phase);
      if (cause.kind === "cancelled") throw error;
      return result;
    }
  } catch (error) {
    throw reported(error, state.phase);
  }

  /** Enters `exiting` and runs the exit in a non-cancellable scope. */
  function exitAt(run: RunOwnerIds, cause: ExitCause, from: PlanPhase): Promise<CodingRunResult> {
    state = { phase: "exiting", sandbox: state.sandbox, cause };
    // From the allocation on, the run may hold a worktree.
    const assignable = !["claiming", "checking_credentials"].includes(from);
    return CancellationScope.nonCancellable(() => exit(run, cause, { assignable }));
  }
}

interface RunOwnerIds {
  taskId: string;
  token: string;
}

/** The forward path, from the credentials to the hand-off. */
async function plan(owner: RunOwnerIds, progress: Progress): Promise<Forward> {
  const exited = (exit: RunExit): Forward => ({ kind: "exit", exit });
  progress.enter("checking_credentials");
  const credentials = await checkTaskCredentials({ ...owner, phase: "plan" });
  if (!credentials.ok) return exited(credentials.error);
  progress.enter("allocating");
  const allocated = await allocateTaskWorktree(owner);
  if (!allocated.ok) return exited(allocated.error);
  progress.enter("pulling_image");
  await ensureTaskImage({ taskId: owner.taskId });
  progress.enter("creating_sandbox");
  const sandbox = await createTaskSandbox({ ...owner, phase: "plan" });
  if (!sandbox.ok) return exited(sandbox.error);
  progress.planning(sandbox.value);
  const session = await runPlanSession({ ...owner, state: sandbox.value });
  if (!session.ok) return exited(session.error);
  progress.enter("parking");
  const parked = await parkPlan(owner);
  if (!parked.ok) return exited(parked.error);
  return { kind: "parked", gate: parked.value.gate };
}

/** The notice after the hand-off: the task is parked, so a failure is logged. */
async function notifyFinalized(taskId: string, autoApproved: boolean): Promise<void> {
  try {
    await notifyPlanFinalized({ taskId, autoApproved });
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
  const failure = applicationFailureOf(error);
  if (failure?.type === RECORDED_AT_SOURCE) {
    const parsed = RecordedAtSourceSchema.safeParse(failure.details[0]);
    if (parsed.success) return { kind: "exit", exit: parsed.data.exit };
  }
  if (error.cause instanceof TimeoutFailure || error.cause instanceof CancelledFailure) {
    return { kind: "lost", activity };
  }
  return { kind: "failed", activity, type: failure?.type ?? "unknown" };
}

/** The exit (The workflows → `exit`), for a cause the run reached its catch with. */
async function exit(
  owner: RunOwnerIds,
  cause: ExitCause,
  held: { assignable: boolean },
): Promise<CodingRunResult> {
  const runExit = cause.kind === "exit" ? cause.exit : await recordRunFailure({ ...owner, cause });
  const lostAllocation = cause.kind === "lost" && cause.activity === "allocateTaskWorktree";
  return match(runExit)
    .returnType<Promise<CodingRunResult>>()
    .with({ kind: "left", via: "moved" }, async () => "skipped")
    .with({ kind: "recorded" }, { kind: "left", via: "ended" }, async (ended) => {
      const release = await releaseTaskSandbox({ taskId: owner.taskId, stamp: true });
      if (held.assignable && release === "removed" && !lostAllocation) {
        await teardownTaskWorktree({ taskId: owner.taskId });
      } else if (held.assignable) {
        log.warn("plan exit kept the worktree", { taskId: owner.taskId, release });
      }
      const notice = ended.kind === "recorded" ? "failed" : "ended";
      await notifyCodingStream({ taskId: owner.taskId, phase: "plan", notice });
      return ended.kind === "recorded" ? "failed" : "ended";
    })
    .exhaustive();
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
