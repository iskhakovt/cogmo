/**
 * The `runPlanSession` activity: one plan-mode CLI session in the task
 * container, streamed to the task's plan stream, its session id and then its
 * plan written under the run's token. The session runs under the task watch,
 * so a Cancel stops it within a poll. It attaches to the task's live
 * container if this process started it, and otherwise removes the task's
 * containers and creates one.
 */

import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import type { SandboxClient, SandboxSession } from "../../sandbox/index.js";
import type { CodingBackend } from "./backend.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { type CreateTaskSandboxDeps, createTaskContainer } from "./create-task-sandbox.js";
import {
  exitOfFailure,
  failOwnedTask,
  type OwnedWriteDeps,
  ownedWrite,
  type RunOwner,
} from "./fail-owned-task.js";
import type { PlanStreamHandle } from "./progress-stream.js";
import type { RunExit } from "./run-exit.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";
import { watchedWork } from "./task-watch.js";
import type { TaskFailure } from "./types.js";

export interface PlanSessionDeps extends Omit<CreateTaskSandboxDeps, "sandbox"> {
  sandbox: Pick<SandboxClient, "tryResumeByTaskId" | "deleteByTaskId" | "capabilities" | "create">;
  backend: CodingBackend;
  /** The task's plan progress, from the streaming registry. */
  planStream(taskId: string): PlanStreamHandle;
}

/** What the session left, once its stream ends without an abort. */
type Streamed =
  | { kind: "completed"; plan: string }
  | { kind: "errored"; failure: TaskFailure }
  | { kind: "exit"; exit: RunExit }
  | { kind: "aborted" };

const log = logger.child({ component: "coding.plan-session" });

const NO_PLAN_PRODUCED: TaskFailure = {
  reason: "no_plan_produced",
  detail: "plan phase produced no plan",
};

export async function runPlanSession(
  deps: PlanSessionDeps,
  args: RunOwner,
  bounds: { cancellation: AbortSignal; intervalMs: number },
): Promise<Result<"completed", RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const stream = deps.planStream(args.taskId);
  const watched = await watchedWork(
    deps,
    { ...args, live: ["planning"] },
    bounds,
    async (signal): Promise<Streamed> => {
      const container = await attachContainer(deps, args);
      if (container.isErr()) return { kind: "exit", exit: container.error };
      return streamPlan(deps, {
        owner: args,
        task,
        repo,
        container: container.value,
        stream,
        signal,
      });
    },
  );
  if (watched.isErr()) return err(watched.error);
  return match(watched.value)
    .returnType<Promise<Result<"completed", RunExit>>>()
    .with({ kind: "completed", plan: P.string.minLength(1) }, async ({ plan }) => {
      const written = await deps.runInTx((tx) =>
        deps.store.setOwnedTaskFields(tx, args.taskId, args.token, { plan }),
      );
      return ownedWrite(written).map(() => "completed" as const);
    })
    .with({ kind: "completed" }, () => fail(deps, args, NO_PLAN_PRODUCED))
    .with({ kind: "errored" }, ({ failure }) => fail(deps, args, failure))
    .with({ kind: "exit" }, async ({ exit }) => err(exit))
    .with({ kind: "aborted" }, () => {
      // `watchedWork` returns the watch's exit or throws Temporal's
      // cancellation for any abort; an abort with neither is a bug.
      throw new Error("plan session aborted with no abort signalled");
    })
    .exhaustive();
}

const PREVIOUS_CONTAINER_UNREMOVED: TaskFailure = {
  reason: "sandbox_not_released",
  detail: "the task's previous container could not be removed",
};

/**
 * The task's live root container, else a new one. A container another
 * process started (a restart, or a crash reconcile that failed to remove it)
 * may still run that process's execs, so it is removed before the create.
 * `deleteByTaskId` resolves only once each container is confirmed gone; a
 * removal refused or unconfirmed fails the task rather than run beside it.
 */
async function attachContainer(
  deps: PlanSessionDeps,
  owner: RunOwner,
): Promise<Result<SandboxSession, RunExit>> {
  const live = await deps.sandbox.tryResumeByTaskId(owner.taskId);
  if (live !== null) return ok(live);
  const removed = await ResultAsync.fromPromise(
    deps.sandbox.deleteByTaskId(owner.taskId),
    (error: unknown) => error,
  );
  return removed.match(
    () => createTaskContainer(deps, owner),
    async (error) => {
      log.warn({ err: error, taskId: owner.taskId }, "removing the task's containers failed");
      const failure = PREVIOUS_CONTAINER_UNREMOVED;
      return err(exitOfFailure(await failOwnedTask(deps, owner, failure), failure));
    },
  );
}

async function fail(
  deps: OwnedWriteDeps,
  owner: RunOwner,
  failure: TaskFailure,
): Promise<Result<"completed", RunExit>> {
  return err(exitOfFailure(await failOwnedTask(deps, owner, failure), failure));
}

/** Runs `backend.plan`, threading its events into the plan stream and the row. */
async function streamPlan(
  deps: PlanSessionDeps,
  args: {
    owner: RunOwner;
    task: CodingTaskRow;
    repo: CodingRepoRow;
    container: SandboxSession;
    stream: PlanStreamHandle;
    signal: AbortSignal;
  },
): Promise<Streamed> {
  const { owner, task, repo, container, stream, signal } = args;
  const seen: { plan: string; failure: TaskFailure | null } = { plan: "", failure: null };
  for await (const event of deps.backend.plan({ task, repo, container, signal })) {
    const stop = await match(event)
      .returnType<Promise<Streamed | null>>()
      // For the execute phase's `--resume`, as soon as the CLI names it.
      .with({ kind: "session_started" }, async ({ sessionId }) => {
        const written = await deps.runInTx((tx) =>
          deps.store.setOwnedTaskFields(tx, owner.taskId, owner.token, { sessionId }),
        );
        return ownedWrite(written).match(
          () => null,
          (exit): Streamed => ({ kind: "exit", exit }),
        );
      })
      .with({ kind: "text_delta" }, async ({ text }) => {
        await stream.appendText(text);
        return null;
      })
      .with({ kind: "plan_ready" }, async (e) => {
        seen.plan = e.plan;
        return null;
      })
      .with({ kind: "complete" }, async (e) => {
        if (e.isError) {
          seen.failure = { reason: "cli_exit_error", detail: `claude exit code ${e.exitCode}` };
        }
        return null;
      })
      // The plan stream carries the plan's text through `text_delta` and
      // `plan_ready`; the CLI's `ExitPlanMode` tool call repeats it.
      .with({ kind: P.union("tool_call", "tool_result") }, async () => null)
      .with({ kind: "aborted" }, async (): Promise<Streamed> => ({ kind: "aborted" }))
      .exhaustive();
    if (stop !== null) return stop;
  }
  if (seen.failure !== null) return { kind: "errored", failure: seen.failure };
  return { kind: "completed", plan: seen.plan };
}
