/**
 * The `createTaskSandbox` activity: create the task container a session runs
 * in, labelled with the task, and write its `container_id` under the run's
 * token, with the execute phase's sandbox usage block. A verify run's
 * sessions write neither: `stage` and `suite` hold no credential and share the
 * scratch directory, created anew for `stage`; `publish` mounts the task's
 * askpass dir, written after the removal, which wipes it. The task's
 * containers are removed first: a container another process instance started
 * may still run that instance's execs, and one a hand-back failed to remove
 * shares the task's worktree. The Claude token is loaded here, where it is
 * used, and goes no further than the container's env. Each effect is fenced
 * (`fenceEffect`), so an attempt that outlived its timeout creates nothing
 * after the run's exit.
 */

import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import { cleanupAskpass } from "../../sandbox/askpass.js";
import type {
  AskpassSpec,
  SandboxClient,
  SandboxSession,
  SandboxSessionState,
} from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import { loadTaskAndRepo } from "./coding-run.js";
import {
  exitOfFailure,
  failedExit,
  failOwnedTask,
  fenceEffect,
  type OwnedWriteDeps,
  ownedWrite,
  type RunOwner,
} from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import type { TaskLeftRow } from "./store/index.js";
import {
  buildWorktreeSpec,
  loadSandboxEnv,
  type SandboxAuthDeps,
  taskImage,
  taskSessionSpec,
  type VerifySession,
  verifySessionSpec,
} from "./task-sandbox.js";
import type { TaskFailure } from "./types.js";
import { provisionVerifyAskpass } from "./verify-askpass.js";
import { recreateVerifyScratch, removeVerifyScratch, verifyScratchFor } from "./verify-scratch.js";

const log = logger.child({ component: "coding.create-task-sandbox" });

export interface CreateTaskSandboxDeps extends OwnedWriteDeps, SandboxAuthDeps {
  sandbox: Pick<SandboxClient, "create">;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  taskTtlMs: number;
}

/**
 * What a container is created for: the plan run; the execute run, which
 * records its usage; or one of the verify run's three sessions. `verify` is
 * scheduled only by a run from before those, whose one container would hold
 * the push credentials beside the suite, so none is created for it.
 */
export interface CreateTaskSandboxArgs extends RunOwner {
  phase: "plan" | "execute" | "verify" | "stage" | "suite" | "publish";
}

/** A removal of the task's containers refused or unconfirmed. */
const PREVIOUS_CONTAINER_UNREMOVED: TaskFailure = {
  reason: "sandbox_not_released",
  detail: "the task's previous container could not be removed",
};

const SINGLE_VERIFY_CONTAINER_REFUSED: TaskFailure = {
  reason: "sandbox_not_released",
  detail: "Cogmo was upgraded while the task was being verified",
};

type CreateTaskSandboxUseCaseDeps = CreateTaskSandboxDeps & {
  sandbox: Pick<SandboxClient, "deleteByTaskId">;
  /** Host root of the per-task askpass dirs verify's container mounts. */
  askpassBaseDir: string;
};

/**
 * A create that throws may leave a labelled container; the exit's release
 * sweeps the label. A run that lost the task after the create leaves the
 * container to the exit (`left` ended) or the reaper's passes (`left`
 * moved). `signal` is the activity's cancellation, aborted at its timeout.
 */
export async function createTaskSandbox(
  deps: CreateTaskSandboxUseCaseDeps,
  args: CreateTaskSandboxArgs,
  signal: AbortSignal,
): Promise<Result<SandboxSessionState, RunExit>> {
  const removed = await removeTaskContainers(deps, args, signal);
  if (removed.isErr()) return err(removed.error);
  return match(args.phase)
    .returnType<Promise<Result<SandboxSessionState, RunExit>>>()
    .with("verify", () => failedExit(deps, args, SINGLE_VERIFY_CONTAINER_REFUSED))
    .with("publish", async () => {
      const worktreePath = await taskWorktreePath(deps, args.taskId);
      const fenced = await fenceEffect(deps, args, signal);
      if (fenced.isErr()) return err(fenced.error);
      await removeVerifyScratch(worktreePath);
      return withVerifyAskpass(deps, args, signal, (askpass, fence) =>
        createVerifySession(deps, args, () => ({ phase: "publish", askpass }), fence),
      );
    })
    .with("stage", async () => {
      const worktreePath = await taskWorktreePath(deps, args.taskId);
      const fenced = await fenceEffect(deps, args, signal);
      if (fenced.isErr()) return err(fenced.error);
      const scratch = await recreateVerifyScratch(worktreePath);
      const created = await createVerifySession(
        deps,
        args,
        () => ({ phase: "stage", scratch }),
        () => fenceEffect(deps, args, signal),
      );
      return created.map((session) => session.state);
    })
    .with("suite", async () => {
      const created = await createVerifySession(
        deps,
        args,
        (worktreePath) => ({ phase: "suite", scratch: verifyScratchFor(worktreePath) }),
        () => fenceEffect(deps, args, signal),
      );
      return created.map((session) => session.state);
    })
    .with("plan", "execute", async (phase) => {
      const created = await createTaskContainer(deps, { ...args, phase }, () =>
        fenceEffect(deps, args, signal),
      );
      return created.map((session) => session.state);
    })
    .exhaustive();
}

/** The task's host worktree, which the plan run allocated. */
async function taskWorktreePath(deps: CreateTaskSandboxDeps, taskId: string): Promise<string> {
  const { task } = await loadTaskAndRepo(deps, taskId);
  if (task.worktreeAssignment === null) throw new Error(`coding task ${taskId} has no worktree`);
  return buildWorktreeSpec(task.worktreeAssignment).hostPath;
}

/** One of the verify run's sessions. `fence` runs after every load, immediately before the create. */
async function createVerifySession(
  deps: CreateTaskSandboxDeps,
  owner: RunOwner,
  sessionFor: (worktreePath: string) => VerifySession,
  fence: () => Promise<Result<void, RunExit>>,
): Promise<Result<SandboxSession, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, owner.taskId);
  const assignment = task.worktreeAssignment;
  if (assignment === null) throw new Error(`coding task ${task.id} has no worktree to verify`);
  const spec = verifySessionSpec({
    task,
    assignment,
    session: sessionFor(buildWorktreeSpec(assignment).hostPath),
    image: taskImage(repo, deps.devbaseImage),
    resourceLimits: deps.defaultResourceLimits,
    taskTtlMs: deps.taskTtlMs,
  });
  const fenced = await fence();
  if (fenced.isErr()) return err(fenced.error);
  return ok(await deps.sandbox.create(spec));
}

/**
 * A create that mounts the askpass dir: the dir written behind a fence, then
 * the fence again immediately before the create and after it, since the create
 * writes no row that would refuse a run that lost the task. A refused fence
 * removes the dir this attempt wrote, unless a successor holds the task; a container created
 * before the refusal is left to the reaper's TTL pass, since a removal by the
 * task's label could take the exit's salvage container.
 */
async function withVerifyAskpass(
  deps: CreateTaskSandboxUseCaseDeps,
  args: RunOwner,
  signal: AbortSignal,
  create: (
    askpass: AskpassSpec,
    fence: () => Promise<Result<void, RunExit>>,
  ) => Promise<Result<SandboxSession, RunExit>>,
): Promise<Result<SandboxSessionState, RunExit>> {
  const askpass = await provisionVerifyAskpass(deps, args, signal);
  if (askpass.isErr()) return err(askpass.error);
  const created = await create(askpass.value, () => fenceOrRelease(deps, args, signal));
  if (created.isErr()) return err(created.error);
  const afterCreate = await fenceOrRelease(deps, args, signal);
  if (afterCreate.isErr()) {
    log.warn({ taskId: args.taskId }, "verify container created for a run that lost the task");
    return err(afterCreate.error);
  }
  return ok(created.value.state);
}

/**
 * The fence; when it refuses, the askpass dir goes unless a successor holds
 * the task, and when it throws, the dir goes: the attempt's own run is past
 * it, and no successor takes a task from a create that never returned.
 */
async function fenceOrRelease(
  deps: CreateTaskSandboxUseCaseDeps,
  owner: RunOwner,
  signal: AbortSignal,
): Promise<Result<void, RunExit>> {
  const release = (): void =>
    cleanupAskpass({ baseDir: deps.askpassBaseDir, rootTaskId: owner.taskId });
  const fenced = await fenceEffect(deps, owner, signal).catch((aborted: unknown) => {
    release();
    throw aborted;
  });
  if (fenced.isErr()) {
    match(fenced.error)
      .with({ kind: "left", via: "moved" }, () => undefined)
      .with({ kind: "left", via: "ended" }, { kind: "recorded" }, () => release())
      .exhaustive();
  }
  return fenced;
}

/**
 * Removes the task's containers through their rows, behind the fence, so a
 * run that lost the task, or an attempt past its timeout, removes nothing.
 * `deleteByTaskId` resolves only once each container is confirmed gone; a
 * removal refused or unconfirmed fails the task rather than create a
 * container beside it.
 */
export async function removeTaskContainers(
  deps: OwnedWriteDeps & { sandbox: Pick<SandboxClient, "deleteByTaskId"> },
  owner: RunOwner,
  signal: AbortSignal,
): Promise<Result<void, RunExit>> {
  const owned = await fenceEffect(deps, owner, signal);
  if (owned.isErr()) return err(owned.error);
  const removed = await ResultAsync.fromPromise(
    deps.sandbox.deleteByTaskId(owner.taskId),
    (error: unknown) => error,
  );
  if (removed.isOk()) return ok(undefined);
  log.warn({ err: removed.error, taskId: owner.taskId }, "removing the task's containers failed");
  const failure = PREVIOUS_CONTAINER_UNREMOVED;
  return err(exitOfFailure(await failOwnedTask(deps, owner, failure), failure));
}

/**
 * The create, returning the session for a caller that runs in it. `fence`
 * runs after every load, immediately before the create.
 */
export async function createTaskContainer(
  deps: CreateTaskSandboxDeps,
  args: RunOwner & { phase: "plan" | "execute" },
  fence: () => Promise<Result<void, RunExit>>,
): Promise<Result<SandboxSession, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const assignment = task.worktreeAssignment;
  if (assignment === null) throw new Error(`coding task ${task.id} has no worktree to mount`);
  const env = await loadSandboxEnv(deps);
  if (env.isErr()) {
    const failure = { reason: "credentials_unavailable", detail: env.error.message } as const;
    return err(exitOfFailure(await failOwnedTask(deps, args, failure), failure));
  }
  const limits = deps.defaultResourceLimits;
  const spec = taskSessionSpec({
    task,
    assignment,
    image: taskImage(repo, deps.devbaseImage),
    resourceLimits: limits,
    taskTtlMs: deps.taskTtlMs,
    env: env.value,
  });
  const fenced = await fence();
  if (fenced.isErr()) return err(fenced.error);
  const session = await deps.sandbox.create(spec);
  const createdAt = new Date().toISOString();
  const { state } = session;
  const written = await deps.runInTx(async (tx) => {
    // `containers` is the column's FK target.
    const container = await deps.store.setOwnedTaskFields(tx, args.taskId, args.token, {
      containerId: state.containerRowId,
    });
    return match(container)
      .returnType<Promise<{ kind: "written" } | TaskLeftRow>>()
      .with({ kind: "written" }, () =>
        match(args.phase)
          .returnType<Promise<{ kind: "written" } | TaskLeftRow>>()
          .with("plan", async () => ({ kind: "written" }))
          .with("execute", () =>
            // The sandbox's raw telemetry: backend, start time, reserved resources.
            deps.store.setTaskResourceUsage(tx, args.taskId, args.token, {
              sandbox: {
                backend: "local-docker",
                created_at: createdAt,
                provisioned: { cpu: limits.cpus, memory_bytes: limits.memory_bytes },
              },
            }),
          )
          .exhaustive(),
      )
      .with({ kind: "left" }, { kind: "not_found" }, async (left) => left)
      .exhaustive();
  });
  return ownedWrite(written).map(() => session);
}
