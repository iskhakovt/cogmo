/**
 * How the execute phase ends, once its session has run: handed to verify,
 * failed, or abandoned to a task that ended under the run.
 */

import { match } from "ts-pattern";
import type { EventPublisher } from "../../inngest/durable.js";
import { buildCodingTaskCliDoneEvent } from "../../inngest/events.js";
import type { BackendUsage } from "./backend.js";
import type { CodingRun, TaskStoreDeps } from "./coding-run.js";
import { completionTokens, type ExecuteSession } from "./execute-session.js";
import type { ExecuteStreamHandle } from "./progress-stream.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";
import { describeTaskFailure, type RecordedFailure, recordTaskFailed } from "./task-failure.js";
import {
  advanceTask,
  reclaimEndedTask,
  reclaimIfEnded,
  stampSandboxDeleted,
} from "./task-lifecycle.js";
import { reapTaskSandbox } from "./task-sandbox.js";
import { safeTeardownWorktree, type TeardownDeps } from "./teardown.js";
import type { TaskFailure, WorktreeAssignment } from "./types.js";

interface ExecuteOutcomeDeps extends TaskStoreDeps, TeardownDeps {}

/** The task's repo, worktree and progress stream, which every exit touches. */
interface ExecuteExitContext {
  repo: CodingRepoRow;
  assignment: WorktreeAssignment;
  stream: ExecuteStreamHandle;
}

/** What started an execute run: the plan gate clearing, or a pre-submit refusal granting fix pass `fixPass`. */
export type ExecuteTrigger = { kind: "approved" } | { kind: "fix"; fixPass: number };

/**
 * Below the claim on purpose: a throw here fails the function, which sends
 * `coding-task-reconcile` at a row that — before the claim — this run has no
 * title to. The three fields are the plan phase's and this run never writes
 * them, so checking them in the bare body is stable across replays. The
 * row's CHECKs hold `plan_approved_at` set at `executing`; `session_id` and
 * `worktree_assignment` have no CHECK, since the plan run advances to
 * `awaiting_approval` whether or not the backend reported a session id. A
 * fix pass starts a fresh session, so needs no session id.
 */
export async function checkExecutable(
  task: CodingTaskRow,
  stream: ExecuteStreamHandle,
  trigger: ExecuteTrigger,
): Promise<{ session: ExecuteSession; worktreeAssignment: WorktreeAssignment }> {
  const failedCheck = async (message: string): Promise<Error> => {
    await stream.fail(message).catch(() => {});
    return new Error(message);
  };
  if (!task.planApprovedAt) {
    throw await failedCheck(
      `coding task ${task.id} has no plan_approved_at — execute fired prematurely`,
    );
  }
  const { sessionId } = task;
  const session = await match(trigger)
    .returnType<Promise<ExecuteSession>>()
    .with({ kind: "approved" }, async () => {
      if (!sessionId) {
        throw await failedCheck(
          `coding task ${task.id} has no session_id — plan phase didn't capture it`,
        );
      }
      return { kind: "resume", sessionId };
    })
    .with({ kind: "fix" }, async ({ fixPass }) => ({ kind: "fix", fixPass }))
    .exhaustive();
  if (!task.worktreeAssignment) {
    throw await failedCheck(`coding task ${task.id} has no worktree_assignment`);
  }
  return { session, worktreeAssignment: task.worktreeAssignment };
}

/**
 * Records the failure and tears the task down, resolving to the failure as
 * recorded, masked. When the task had already ended under the run (a Cancel
 * during `execute-cli`), nothing is recorded: the run reclaims its worktree
 * and sandbox and resolves to `ended`.
 */
export async function endExecuteFailed(
  run: CodingRun,
  deps: ExecuteOutcomeDeps,
  exit: ExecuteExitContext,
  failure: TaskFailure,
): Promise<RecordedFailure> {
  const recorded = await recordTaskFailed(run, deps, failure, "transition-failed");
  await match(recorded)
    .with({ kind: "ended" }, () =>
      reclaimEndedTask(run, deps, {
        repo: exit.repo,
        assignment: exit.assignment,
        sandbox: { kind: "reap", stampStepId: "persist-sandbox-deleted" },
        notify: { stream: exit.stream, message: "Task cancelled while executing." },
      }),
    )
    .with({ kind: "recorded" }, ({ failure: recordedFailure }) =>
      tearDownFailedExecute(run, deps, exit, recordedFailure),
    )
    .exhaustive();
  return recorded;
}

/** The failure is committed: reap the worktree and sandbox, then tell the stream. */
async function tearDownFailedExecute(
  run: CodingRun,
  deps: ExecuteOutcomeDeps,
  exit: ExecuteExitContext,
  failure: TaskFailure,
): Promise<void> {
  await run.stepRun("teardown-worktree", () =>
    safeTeardownWorktree(deps, {
      repo: exit.repo,
      taskId: run.taskId,
      worktreeAssignment: exit.assignment,
    }),
  );
  await reapTaskSandbox(run, deps.sandbox, "teardown");
  await stampSandboxDeleted(run, deps, "persist-sandbox-deleted");
  // The status is committed: a subscriber error must not reach the catch
  // and write a second, less informative failed status over this reason.
  await exit.stream.complete(false).catch((streamErr: unknown) => {
    run.log.warn({ err: streamErr }, "execute stream complete(false) notification failed");
  });
  await exit.stream.fail(describeTaskFailure(failure)).catch((streamErr: unknown) => {
    run.log.warn({ err: streamErr }, "execute stream fail notification failed");
  });
}

/**
 * `handed_off`: the task is at `pending_verify` and `coding/task/cli-done`
 * is out. `left_executing`: the task moved out of `executing` under this
 * run — a Cancel during `execute-cli` — so no hand-off happened.
 */
type HandOffOutcome = "handed_off" | "left_executing";

/**
 * `pending_verify`, then reap this container before emitting
 * `coding/task/cli-done`, so the verify run gets a fresh container with its
 * own secrets bound rather than reusing this one. The step boundary covers
 * replay; the `cli-done-<taskId>` id, suffixed per fix pass, covers the
 * crash window it can't, and past the bus's window the verify claim skips a
 * duplicate.
 *
 * The transition is conditional on `executing`, so a Cancel that landed
 * during `execute-cli` stays cancelled, and the run reclaims the worktree
 * and sandbox it holds instead of handing off.
 */
export async function handOffToVerify(
  run: CodingRun,
  deps: ExecuteOutcomeDeps,
  inngest: EventPublisher,
  exit: ExecuteExitContext & { usage: BackendUsage | undefined; fixPass: number },
): Promise<HandOffOutcome> {
  // `transition-pending-verify` supersedes `set-status-pending-verify`, an
  // unconditional write that memoized `void`. A run in flight that already
  // ran the old step never asks for it again; it runs this one instead,
  // finds the row `stale` at `pending_verify` (verify can't claim it before
  // `emit-cli-done`), and carries on.
  const pendingVerify = await advanceTask(run, deps, {
    stepId: "transition-pending-verify",
    from: "executing",
    to: "pending_verify",
  });
  if (pendingVerify.kind === "left") {
    run.log.info(
      { transition: pendingVerify.transition, via: pendingVerify.via },
      "execute: task left `executing` mid-session — stopping",
    );
    await reclaimIfEnded(run, deps, pendingVerify, {
      repo: exit.repo,
      assignment: exit.assignment,
      sandbox: { kind: "reap", stampStepId: "persist-sandbox-deleted" },
      notify: { stream: exit.stream, message: "Task cancelled while executing." },
    });
    return "left_executing";
  }
  await reapTaskSandbox(run, deps.sandbox, "teardown");
  await stampSandboxDeleted(run, deps, "persist-sandbox-deleted");
  await run.stepRun("emit-cli-done", () =>
    inngest
      .send(buildCodingTaskCliDoneEvent({ taskId: run.taskId, fixPass: exit.fixPass }))
      .then(() => undefined),
  );
  // After the durable work: a subscriber failure (a transient Telegram error
  // on the final edit) must not regress `pending_verify` to `failed`.
  await exit.stream.complete(true, completionTokens(exit.usage)).catch((streamErr: unknown) => {
    run.log.warn(
      { err: streamErr },
      "execute stream complete notification failed (task already pending_verify)",
    );
  });
  return "handed_off";
}
