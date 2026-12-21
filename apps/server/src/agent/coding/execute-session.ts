/**
 * The `runExecuteSession` activity: the plan's CLI session resumed with edits
 * allowed, or a fix pass's fresh one, in the run's container, streamed to the
 * task's execute stream, and what it cost written under the run's token. The
 * session runs under the task watch, so a Cancel stops it within a poll. It
 * runs only in the container the run holds, and only while this process
 * started it: a container another instance started may still run that
 * instance's execs.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { SandboxClient, SandboxSession, SandboxSessionState } from "../../sandbox/index.js";
import type { BackendUsage, CodingBackend, CodingEvent } from "./backend.js";
import type { ExecuteSessionKind } from "./check-executable.js";
import { loadTaskAndRepo } from "./coding-run.js";
import {
  exitOfFailure,
  failOwnedTask,
  type OwnedWriteDeps,
  ownedWrite,
  type RunOwner,
} from "./fail-owned-task.js";
import { loadFixContext } from "./fix-pass.js";
import type { ExecuteStreamHandle } from "./progress-stream.js";
import type { RunExit } from "./run-exit.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";
import { watchedWork } from "./task-watch.js";
import type { SessionUsage, TaskFailure } from "./types.js";

const log = logger.child({ component: "coding.execute-session" });

export interface ExecuteSessionDeps extends OwnedWriteDeps {
  sandbox: Pick<SandboxClient, "tryResumeByTaskId">;
  backend: CodingBackend;
  /** The task's execute progress, from the streaming registry. */
  executeStream(taskId: string): ExecuteStreamHandle;
}

/** The session's own token counts, for the completion banner: null when the backend reported neither pair. */
export interface SessionTokens {
  input: number;
  output: number;
}

/** A completed session, with its own token counts. */
export interface ExecuteSessionCompleted {
  tokens: SessionTokens | null;
}

export interface RunExecuteSessionArgs extends RunOwner {
  /** The container the run holds: the plan's, resumed, or one this run created. */
  state: SandboxSessionState;
  session: ExecuteSessionKind;
  /** The run's pass, from its trigger: 0 for the approved plan's run. */
  fixPass: number;
}

/** What the session left, once its stream ends without an abort. */
type Streamed =
  | { kind: "completed"; usage: BackendUsage | undefined }
  | { kind: "errored"; failure: TaskFailure }
  | { kind: "not_live" }
  | { kind: "aborted" };

const CONTAINER_NOT_LIVE: TaskFailure = {
  reason: "sandbox_not_released",
  detail: "the run's container is gone, or another process instance started it",
};

export async function runExecuteSession(
  deps: ExecuteSessionDeps,
  args: RunExecuteSessionArgs,
  bounds: { cancellation: AbortSignal; intervalMs: number },
): Promise<Result<ExecuteSessionCompleted, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const stream = deps.executeStream(args.taskId);
  const watched = await watchedWork(
    deps,
    { ...args, live: ["executing"] },
    bounds,
    async (signal): Promise<Streamed> => {
      const container = await runContainer(deps, args);
      if (container === null) return { kind: "not_live" };
      await stream.started();
      const events = await sessionEvents(deps, { args, task, repo, container, signal });
      return streamExecute(events, stream);
    },
  );
  if (watched.isErr()) return err(watched.error);
  return match(watched.value)
    .returnType<Promise<Result<ExecuteSessionCompleted, RunExit>>>()
    .with({ kind: "completed" }, async ({ usage }) =>
      (await recordUsage(deps, args, usage)).map(() => ({ tokens: completionTokens(usage) })),
    )
    .with({ kind: "errored" }, ({ failure }) => fail(deps, args, failure))
    .with({ kind: "not_live" }, () => fail(deps, args, CONTAINER_NOT_LIVE))
    .with({ kind: "aborted" }, () => {
      // `watchedWork` returns the watch's exit or throws Temporal's
      // cancellation for any abort; an abort with neither is a bug.
      throw new Error("execute session aborted with no abort signalled");
    })
    .exhaustive();
}

/**
 * The run's container, iff it is the task's live root container and this
 * process started it (`tryResumeByTaskId` skips another instance's).
 */
async function runContainer(
  deps: ExecuteSessionDeps,
  args: RunExecuteSessionArgs,
): Promise<SandboxSession | null> {
  const live = await deps.sandbox.tryResumeByTaskId(args.taskId);
  if (live === null) return null;
  return live.state.dockerId === args.state.dockerId ? live : null;
}

/** The session's events: the plan's session resumed, or a fix pass's prompt built from the row. */
async function sessionEvents(
  deps: ExecuteSessionDeps,
  ctx: {
    args: RunExecuteSessionArgs;
    task: CodingTaskRow;
    repo: CodingRepoRow;
    container: SandboxSession;
    signal: AbortSignal;
  },
): Promise<AsyncIterable<CodingEvent>> {
  const { args, task, repo, container, signal } = ctx;
  return match(args.session)
    .returnType<Promise<AsyncIterable<CodingEvent>>>()
    .with("resume", async () => {
      // `checkExecutable` read it before the session started.
      if (task.sessionId === null) throw new Error(`coding task ${task.id} has no session_id`);
      return deps.backend.execute({ task, repo, container, signal }, task.sessionId);
    })
    .with("fix", async () => {
      const { task: row, fix } = await loadFixContext(deps, args.taskId, repo);
      return deps.backend.fix({ task: row, repo, container, signal }, fix);
    })
    .exhaustive();
}

async function fail(
  deps: OwnedWriteDeps,
  owner: RunOwner,
  failure: TaskFailure,
): Promise<Result<never, RunExit>> {
  return err(exitOfFailure(await failOwnedTask(deps, owner, failure), failure));
}

/**
 * The session's usage, under the run's token: the approved plan's run sets
 * it, a fix pass adds its own to the task's, once per pass. Nothing reported
 * writes nothing.
 */
async function recordUsage(
  deps: OwnedWriteDeps,
  args: RunExecuteSessionArgs,
  usage: BackendUsage | undefined,
): Promise<Result<void, RunExit>> {
  const row: SessionUsage = {
    ...(usage?.inputTokens != null && { tokens_input: usage.inputTokens }),
    ...(usage?.outputTokens != null && { tokens_output: usage.outputTokens }),
    ...(usage?.costUsd != null && { cost_usd: usage.costUsd }),
  };
  if (Object.keys(row).length === 0) return ok(undefined);
  const written = await deps.runInTx((tx) =>
    match(args.session)
      .with("resume", () => deps.store.setTaskResourceUsage(tx, args.taskId, args.token, row))
      .with("fix", async () => {
        const added = await deps.store.addTaskResourceUsage(
          tx,
          args.taskId,
          args.token,
          row,
          args.fixPass,
        );
        return match(added)
          .with({ kind: "added" }, () => ({ kind: "written" }) as const)
          .with({ kind: "already_counted" }, () => {
            log.info({ taskId: args.taskId, fixPass: args.fixPass }, "fix pass usage counted");
            return { kind: "written" } as const;
          })
          .with({ kind: "left" }, { kind: "not_found" }, (left) => left)
          .exhaustive();
      })
      .exhaustive(),
  );
  return ownedWrite(written);
}

/** The session's token counts for the completion banner, when the backend reported both. */
function completionTokens(usage: BackendUsage | undefined): SessionTokens | null {
  return usage?.inputTokens != null && usage?.outputTokens != null
    ? { input: usage.inputTokens, output: usage.outputTokens }
    : null;
}

async function streamExecute(
  events: AsyncIterable<CodingEvent>,
  stream: ExecuteStreamHandle,
): Promise<Streamed> {
  const seen: { failure: TaskFailure | null; usage: BackendUsage | undefined } = {
    failure: null,
    usage: undefined,
  };
  for await (const event of events) {
    const stop = await match(event)
      .returnType<Promise<Streamed | null>>()
      // The plan phase's persisted id stays authoritative, so neither a
      // resumed nor a fix session's id is written.
      .with({ kind: "session_started" }, async () => null)
      .with({ kind: "text_delta" }, async ({ text }) => {
        await stream.appendText(text);
        return null;
      })
      .with({ kind: "tool_call" }, async ({ tool }) => {
        await stream.toolCall(tool);
        return null;
      })
      .with({ kind: "tool_result" }, async ({ tool, ok, summary }) => {
        await stream.toolResult(tool, ok, summary);
        return null;
      })
      .with({ kind: "complete" }, async (e) => {
        if (e.usage) seen.usage = e.usage;
        if (e.isError) {
          seen.failure = { reason: "cli_exit_error", detail: `claude exit code ${e.exitCode}` };
        }
        return null;
      })
      // Execute mode never presents a plan; a stray `plan_ready` carries nothing to stream.
      .with({ kind: "plan_ready" }, async () => null)
      .with({ kind: "aborted" }, async (): Promise<Streamed> => ({ kind: "aborted" }))
      .exhaustive();
    if (stop !== null) return stop;
  }
  if (seen.failure !== null) return { kind: "errored", failure: seen.failure };
  return { kind: "completed", usage: seen.usage };
}
