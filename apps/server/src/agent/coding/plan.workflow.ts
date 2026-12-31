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
  CancellationScope,
  defineQuery,
  log,
  proxyActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import type { SandboxSessionState } from "../../sandbox/index.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { RunOwner } from "./fail-owned-task.js";
import type { CodingRunResult, PLAN_PHASES, RunExit } from "./run-exit.js";
import {
  causeOf,
  type ExitCause,
  endUnlessCancelled,
  exitOf,
  FORWARD,
  HAND_ON_WRITE,
  notifyAfterHandOff,
  notifyCodingStream,
  type RunState,
  releaseTaskSandbox,
  reported,
  settleWorktree,
  type WorktreeFate,
} from "./run-workflow.js";
import { CLI_SESSION_TIMEOUT_MS } from "./session-budgets.js";
import type { CodingTaskActivities } from "./task-activities.js";

type PlanPhase = (typeof PLAN_PHASES)[number];

/** Where the run is, and the sandbox it holds; `exiting` carries why. */
export type PlanRunState = RunState<PlanPhase>;

export const codingRunStateQuery = defineQuery<PlanRunState>("codingRunState");

const { claimCodingTask, checkTaskCredentials } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
});

const { parkPlan } = proxyActivities<CodingTaskActivities>(HAND_ON_WRITE);

const { notifyPlanFinalized } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 1 },
});

const { allocateTaskWorktree } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "15m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

const { ensureTaskImage } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "30m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

const { createTaskSandbox } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "5m",
  retry: { maximumAttempts: 1 },
});

const { runPlanSession } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: CLI_SESSION_TIMEOUT_MS,
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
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

/** The forward path, from the credentials to the hand-off. */
async function plan(owner: RunOwner, progress: Progress): Promise<Forward> {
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
  const sandbox = await createTaskSandbox({ ...owner, phase: "plan" });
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
function notifyFinalized(taskId: string): Promise<void> {
  return notifyAfterHandOff(() => notifyPlanFinalized({ taskId }), {
    taskId,
    notice: "plan_finalized",
  });
}

/** The exit (The workflows → `exit`), for a cause the run reached its catch with. */
async function exit(owner: RunOwner, cause: ExitCause, from: PlanPhase): Promise<CodingRunResult> {
  const runExit = await exitOf(owner, cause);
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
    const release = await releaseTaskSandbox(owner);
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
    await settleWorktree(owner.taskId, fate);
    await notifyCodingStream({ taskId: owner.taskId, phase: "plan", notice });
    return notice;
  }
}
