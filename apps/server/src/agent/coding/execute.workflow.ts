/**
 * `coding-task-execute`'s and `coding-task-execute-fix`'s run
 * (design/coding-delegation.md → The workflows): claim the task, check the
 * plan phase's fields outside the failure path, then the plan's container
 * resumed or credentials → image → sandbox, the session, and the hand-off to
 * verify, with the handed-off notice after it. Every `RunExit`, and every
 * failure the catch maps, takes the exit: release the sandbox, tear the
 * worktree down, notify the stream. The exit runs in a non-cancellable scope.
 * A failure that reaches the top, other than the workflow's own
 * cancellation, reports as `coding_run_failed` with the phase.
 */

import {
  CancellationScope,
  defineQuery,
  log,
  proxyActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { SandboxSessionState } from "../../sandbox/index.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { ExecuteSessionKind, ExecuteTrigger } from "./check-executable.js";
import type { SessionTokens } from "./execute-session.js";
import type { RunOwner } from "./fail-owned-task.js";
import type { CodingRunResult, EXECUTE_PHASES, RunExit } from "./run-exit.js";
import {
  causeOf,
  type ExitCause,
  endUnlessCancelled,
  exitOf,
  FORWARD,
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

type ExecutePhase = (typeof EXECUTE_PHASES)[number];

/** Where the run is, and the sandbox it holds; `exiting` carries why. */
export type ExecuteRunState = RunState<ExecutePhase>;

export const codingExecuteStateQuery = defineQuery<ExecuteRunState>("codingRunState");

const { claimCodingTask, checkExecutable, checkTaskCredentials } =
  proxyActivities<CodingTaskActivities>({
    ...FORWARD,
    startToCloseTimeout: "30s",
    retry: { maximumAttempts: 3 },
  });

const { tryResumeTaskSandbox } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 3 },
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

const { runExecuteSession } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: CLI_SESSION_TIMEOUT_MS,
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

const { handOffToVerify } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "2m",
  retry: { maximumAttempts: 1 },
});

const { readHandOff } = proxyActivities<CodingTaskActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
});

/** The execute run's trigger: the plan gate clearing, or a fix pass granted. */
export type ExecuteEvent =
  FlowEventOf<"coding/task/plan-approved"> | FlowEventOf<"coding/task/presubmit-refused">;

/** The run's owner, and the pass its trigger names: 0 for the approved plan's. */
interface ExecuteOwner extends RunOwner {
  fixPass: number;
}

/** How the forward path ended: the hand-off, or an owned write's exit. */
type Forward = { kind: "handed_off" } | { kind: "exit"; exit: RunExit };

/** How the forward path ended, with the phase an exit left from. */
type Ended = { kind: "handed_off" } | { kind: "exit"; cause: ExitCause; from: ExecutePhase };

/** The session's own token counts, once it completed: the handed-off banner's. */
interface Session {
  tokens: SessionTokens | null;
}

/** The run's progress, as the forward path reports it. */
interface Progress {
  enter(phase: Exclude<ExecutePhase, "exiting" | "executing">): void;
  executing(sandbox: SandboxSessionState): void;
}

export async function codingExecuteWorkflow(event: ExecuteEvent): Promise<CodingRunResult> {
  const { workflowId, runId } = workflowInfo();
  const { trigger, fixPass } = match(event)
    .returnType<{ trigger: ExecuteTrigger; fixPass: number }>()
    .with({ name: "coding/task/plan-approved" }, () => ({ trigger: "approved", fixPass: 0 }))
    .with({ name: "coding/task/presubmit-refused" }, ({ data }) => ({
      trigger: "fix",
      fixPass: data.fixPass,
    }))
    .exhaustive();
  const owner: ExecuteOwner = {
    taskId: event.data.taskId,
    token: `${workflowId}@${runId}`,
    fixPass,
  };
  let state: ExecuteRunState = { phase: "claiming", sandbox: null };
  setHandler(codingExecuteStateQuery, () => ({ ...state }));
  const progress: Progress = {
    enter: (phase) => {
      state = { phase, sandbox: state.sandbox };
    },
    executing: (sandbox) => {
      state = { phase: "executing", sandbox };
    },
  };

  try {
    const claim = await match(trigger)
      .with("approved", () => claimCodingTask({ ...ownerIds(owner), claim: "execute" }))
      .with("fix", () => claimCodingTask({ ...ownerIds(owner), claim: "fix", fixPass }))
      .exhaustive();
    return await match(claim)
      .returnType<Promise<CodingRunResult>>()
      .with({ kind: "lost" }, async ({ status }) => {
        log.info("execute claim lost", { taskId: owner.taskId, fixPass, status });
        return "skipped";
      })
      .with({ kind: "owned" }, async () => {
        progress.enter("checking");
        // An invariant miss fails non-retryable here, outside the failure
        // path; the lane's report fails the task.
        const { session } = await checkExecutable({ taskId: owner.taskId, trigger });
        return run(session);
      })
      .exhaustive();
  } catch (error) {
    throw reported(error, state.phase);
  }

  /** The forward path, then the hand-off's notice or the exit, once. */
  async function run(session: ExecuteSessionKind): Promise<CodingRunResult> {
    const completed: Session = { tokens: null };
    const ended = await forwardOrCause(session, completed);
    return match(ended)
      .returnType<Promise<CodingRunResult>>()
      .with({ kind: "handed_off" }, async () => {
        progress.enter("notifying");
        // The task is parked whatever a cancel says: its notice is owed.
        await CancellationScope.nonCancellable(() =>
          notifyHandedOff(owner.taskId, completed.tokens),
        );
        return endUnlessCancelled("pending_verify");
      })
      .with({ kind: "exit" }, async ({ cause, from }) => {
        state = { phase: "exiting", sandbox: state.sandbox, cause };
        const result = await CancellationScope.nonCancellable(() =>
          exit(owner, cause, from, completed.tokens),
        );
        // A cancel that arrived with a mapped failure, or during the exit.
        return endUnlessCancelled(result);
      })
      .exhaustive();
  }

  /** The forward path's end; the catch covers the forward activities only. */
  async function forwardOrCause(session: ExecuteSessionKind, completed: Session): Promise<Ended> {
    try {
      const forward = await execute(owner, session, progress, completed);
      return match(forward)
        .returnType<Ended>()
        .with({ kind: "handed_off" }, () => ({ kind: "handed_off" }))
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

function ownerIds(owner: ExecuteOwner): RunOwner {
  return { taskId: owner.taskId, token: owner.token };
}

/**
 * The forward path, from the sandbox to the hand-off. The approved plan's
 * run resumes the plan's container when this process started it and it
 * outlives another session; a fix pass always creates one.
 */
async function execute(
  owner: ExecuteOwner,
  session: ExecuteSessionKind,
  progress: Progress,
  completed: Session,
): Promise<Forward> {
  const exited = (exit: RunExit): Forward => ({ kind: "exit", exit });
  const ids = ownerIds(owner);
  const resumed = await match(session)
    .with("resume", () => {
      progress.enter("resuming");
      return tryResumeTaskSandbox({ taskId: owner.taskId });
    })
    .with("fix", async () => null)
    .exhaustive();
  let sandbox = resumed;
  if (sandbox === null) {
    progress.enter("checking_credentials");
    const credentials = await checkTaskCredentials(ids);
    if (!credentials.ok) return exited(credentials.error);
    progress.enter("pulling_image");
    await ensureTaskImage({ taskId: owner.taskId });
    progress.enter("creating_sandbox");
    const created = await createTaskSandbox({ ...ids, phase: "execute" });
    if (!created.ok) return exited(created.error);
    sandbox = created.value;
  }
  progress.executing(sandbox);
  const ran = await runExecuteSession({ ...ids, state: sandbox, session, fixPass: owner.fixPass });
  if (!ran.ok) return exited(ran.error);
  completed.tokens = ran.value.tokens;
  progress.enter("handing_off");
  const handedOff = await handOffToVerify({ ...ids, fixPass: owner.fixPass });
  if (!handedOff.ok) return exited(handedOff.error);
  return { kind: "handed_off" };
}

/** The notice after the hand-off: the task is parked, so a failure is logged. */
function notifyHandedOff(taskId: string, tokens: SessionTokens | null): Promise<void> {
  return notifyAfterHandOff(
    () => notifyCodingStream({ taskId, phase: "execute", notice: "handed_off", tokens }),
    { taskId, notice: "handed_off" },
  );
}

/** The exit (The workflows → `exit`), for a cause the run reached its catch with. */
async function exit(
  owner: ExecuteOwner,
  cause: ExitCause,
  from: ExecutePhase,
  tokens: SessionTokens | null,
): Promise<CodingRunResult> {
  const runExit = await exitOf(ownerIds(owner), cause);
  return match({ runExit, from })
    .returnType<Promise<CodingRunResult>>()
    .with({ runExit: { kind: "left" }, from: "handing_off" }, async () => {
      // The hand-off may have committed with its result lost. One read of
      // the row says both whether it did and, if not, where the task went:
      // the failure write's earlier read may predate a Cancel.
      const disposition = await readHandOff({ ...ownerIds(owner), fixPass: owner.fixPass });
      return match(disposition)
        .returnType<Promise<CodingRunResult>>()
        .with("handed_off", async () => {
          await notifyHandedOff(owner.taskId, tokens);
          return "pending_verify";
        })
        .with("ended", "moved", (via) => leave(via))
        .exhaustive();
    })
    .with({ runExit: { kind: "left" } }, ({ runExit: left }) => leave(left.via))
    .with({ runExit: { kind: "recorded" } }, () => cleanUp("failed"))
    .exhaustive();

  /** A task another writer moved is its successor's; one that ended is the run's to clean up. */
  function leave(via: "ended" | "moved"): Promise<CodingRunResult> {
    return match(via)
      .returnType<Promise<CodingRunResult>>()
      .with("moved", async () => "skipped")
      .with("ended", () => cleanUp("ended"))
      .exhaustive();
  }

  async function cleanUp(notice: "failed" | "ended"): Promise<CodingRunResult> {
    const release = await releaseTaskSandbox(ownerIds(owner));
    // The plan phase allocated the worktree, so every execute exit has one.
    const fate = match(release)
      .returnType<WorktreeFate>()
      .with("unconfirmed", () => ({ kind: "keep", why: "release_unconfirmed" }))
      .with("removed", () => ({ kind: "tear_down" }))
      .exhaustive();
    await settleWorktree(owner.taskId, fate);
    await notifyCodingStream({ taskId: owner.taskId, phase: "execute", notice });
    return notice;
  }
}
