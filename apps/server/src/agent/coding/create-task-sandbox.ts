/**
 * The `createTaskSandbox` activity: create the task container a session runs
 * in, labelled with the task, and write its `container_id` under the run's
 * token. The Claude token is loaded here, where it is used, and goes no
 * further than the container's env.
 */

import { err, ok, type Result } from "neverthrow";
import {
  isLocalDockerSessionState,
  type SandboxClient,
  type SandboxSession,
  type SandboxSessionState,
} from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import { loadTaskAndRepo } from "./coding-run.js";
import {
  exitOfFailure,
  failOwnedTask,
  type OwnedWriteDeps,
  ownedWrite,
  type RunOwner,
} from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import {
  loadSandboxEnv,
  type SandboxAuthDeps,
  taskImage,
  taskSessionSpec,
} from "./task-sandbox.js";

export interface CreateTaskSandboxDeps extends OwnedWriteDeps, SandboxAuthDeps {
  sandbox: Pick<SandboxClient, "capabilities" | "create">;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  taskTtlMs: number;
}

/**
 * A create that throws may leave a labelled container; the exit's release
 * sweeps the label. A run that lost the task after the create leaves the
 * container to the exit (`left` ended) or the reaper's TTL pass (`left`
 * moved).
 */
export async function createTaskSandbox(
  deps: CreateTaskSandboxDeps,
  args: RunOwner,
): Promise<Result<SandboxSessionState, RunExit>> {
  return (await createTaskContainer(deps, args)).map((session) => session.state);
}

/** The create, returning the session for a caller that runs in it. */
export async function createTaskContainer(
  deps: CreateTaskSandboxDeps,
  args: RunOwner,
): Promise<Result<SandboxSession, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const assignment = task.worktreeAssignment;
  if (assignment === null) throw new Error(`coding task ${task.id} has no worktree to mount`);
  const env = await loadSandboxEnv(deps);
  if (env.isErr()) {
    const failure = { reason: "credentials_unavailable", detail: env.error.message } as const;
    return err(exitOfFailure(await failOwnedTask(deps, args, failure), failure));
  }
  const session = await deps.sandbox.create(
    taskSessionSpec({
      sandbox: deps.sandbox,
      task,
      assignment,
      askpass: undefined,
      image: taskImage(repo, deps.devbaseImage),
      resourceLimits: deps.defaultResourceLimits,
      taskTtlMs: deps.taskTtlMs,
      env: env.value,
    }),
  );
  const { state } = session;
  if (!isLocalDockerSessionState(state)) return ok(session);
  // `containers` is the column's FK target.
  const written = await deps.runInTx((tx) =>
    deps.store.setOwnedTaskFields(tx, args.taskId, args.token, {
      containerId: state.containerRowId,
    }),
  );
  return ownedWrite(written).map(() => session);
}
