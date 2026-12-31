/**
 * Task-container wiring shared by the coding runs: the spec a task sandbox
 * is created from, re-attaching to it, and releasing it.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type {
  AskpassSpec,
  SandboxClient,
  SandboxSession,
  SandboxSessionState,
  SessionSpec,
  WorktreeSpec,
} from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { loadCodingSandboxEnv } from "./auth.js";
import {
  CLI_SESSION_TIMEOUT_MS,
  containerLifeMs,
  PUBLISH_TREE_TIMEOUT_MS,
  STAGE_TREE_TIMEOUT_MS,
  suiteTimeoutMs,
} from "./session-budgets.js";
import type { CodingRepoRow, CodingStore, CodingTaskRow } from "./store/index.js";
import type { WorktreeAssignment } from "./types.js";
import type { VerifyScratch } from "./verify-scratch.js";

const log = logger.child({ component: "coding.task-sandbox" });

const HOME_VOLUME_PREFIX = "cogmo-task-home";
export const WORKTREE_DIR_IN_CONTAINER = "/workspace";

/** Where the stage session mounts the scratch tree, which the suite session has at `/workspace`. */
export const STAGED_TREE_DIR = "/cogmo-verify/tree";
/** The scratch cache, at one path in the stage and the suite session. */
const VERIFY_CACHE_DIR = "/cogmo-verify/cache";
const VERIFY_CACHE_ENV = "COGMO_VERIFY_CACHE";

/** Carries the assignment's `baseSha` to the skills repo's `.cogmo/verify`. */
const VERIFY_BASE_ENV = "COGMO_VERIFY_BASE";

/**
 * testcontainers' Ryuk reaper needs a host-path bind of the Docker socket,
 * which the Docker API proxy denies, so every coding session turns Ryuk off.
 * The sandbox reaper removes the containers the task starts in its place.
 */
const RYUK_DISABLED_ENV = { TESTCONTAINERS_RYUK_DISABLED: "true" } as const;

/**
 * The task's host worktree, which the sandbox bind-mounts at `/workspace`. A
 * `git-remote` assignment is an invariant violation: only a terminal row from
 * an earlier release holds one.
 */
export function buildWorktreeSpec(assignment: WorktreeAssignment): WorktreeSpec {
  if (assignment.type !== "host-path") {
    throw new Error(`a task sandbox needs a host-path assignment, got ${assignment.type}`);
  }
  return { hostPath: assignment.worktreePath };
}

export interface SandboxAuthDeps {
  runInTx: Transactor;
  secretsStore: SecretsStore;
  /**
   * Test-only override for the in-sandbox coding-auth resolver. Threaded
   * from `BootstrapOptions.codingAuthOverride`; production leaves it
   * undefined so a missing `claude_code_oauth_token` still fails fast.
   */
  loadCodingSandboxEnv?: typeof loadCodingSandboxEnv;
}

/** The Claude Code subscription env the task container is created with. */
export function loadSandboxEnv(deps: SandboxAuthDeps): ReturnType<typeof loadCodingSandboxEnv> {
  const load = deps.loadCodingSandboxEnv ?? loadCodingSandboxEnv;
  return deps.runInTx((tx) => load(tx, deps.secretsStore));
}

/** The repo's devcontainer image, else the default base image. */
export function taskImage(repo: CodingRepoRow, devbaseImage: string): string {
  return repo.devcontainer?.image ?? devbaseImage;
}

/**
 * When the reaper may remove a session's container: the idle TTL past the
 * latest its work can end, so the reaper doesn't cut the work short and a
 * container nothing released still goes.
 */
function expiryAfter(workMs: number, taskTtlMs: number): Date {
  return new Date(Date.now() + containerLifeMs(workMs) + taskTtlMs);
}

/**
 * The `sandbox.create` spec for a task container. Call it inside the
 * activity that creates the container: `expiresAt` is stamped from the clock,
 * and the Claude token in `env` must never reach an activity's result. Its env
 * disables testcontainers' Ryuk and adds `COGMO_VERIFY_BASE` when the
 * assignment has a base; every exec in the session inherits both, as it does
 * the Claude token.
 */
export function taskSessionSpec(args: {
  task: Pick<CodingTaskRow, "id">;
  assignment: WorktreeAssignment;
  image: string;
  resourceLimits: ResourceLimits;
  taskTtlMs: number;
  env: Readonly<Record<string, string>>;
}): SessionSpec {
  return {
    taskId: args.task.id,
    worktree: buildWorktreeSpec(args.assignment),
    homeVolume: { volumeName: `${HOME_VOLUME_PREFIX}-${args.task.id}` },
    image: args.image,
    resourceLimits: args.resourceLimits,
    expiresAt: expiryAfter(CLI_SESSION_TIMEOUT_MS, args.taskTtlMs),
    env: {
      ...args.env,
      ...(args.assignment.baseSha !== undefined && {
        [VERIFY_BASE_ENV]: args.assignment.baseSha,
      }),
      ...RYUK_DISABLED_ENV,
    },
    // The coding CLI reaches its provider, the git remote and package indexes.
    network: "bridge",
    // The repo under work may start containers (testcontainers, compose).
    dockerSocket: true,
  };
}

/** The verify run's sessions (design/coding-delegation.md → Tests without credentials). */
export type VerifySession =
  | { phase: "stage"; scratch: VerifyScratch }
  | { phase: "suite"; scratch: VerifyScratch }
  | { phase: "publish"; askpass: AskpassSpec };

/**
 * The spec of a verify session. None has the Claude token or the task's home
 * volume; only `publish` has the askpass dir, with the worktree read-only; the
 * suite has the scratch tree where the author had the worktree. A repo with an
 * install command has fetched what its suite needs, so that suite gets no
 * network and no Docker API; any other repo's gets both, since its tests may
 * install or start containers.
 */
export function verifySessionSpec(args: {
  task: Pick<CodingTaskRow, "id">;
  repo: Pick<CodingRepoRow, "verifyInstallCommand" | "verifyTimeoutSeconds">;
  assignment: WorktreeAssignment;
  session: VerifySession;
  image: string;
  resourceLimits: ResourceLimits;
  taskTtlMs: number;
}): SessionSpec {
  const { assignment, session } = args;
  const worktree = buildWorktreeSpec(assignment);
  const workMs = match(session)
    .with({ phase: "stage" }, () => STAGE_TREE_TIMEOUT_MS)
    .with({ phase: "suite" }, () => suiteTimeoutMs(args.repo.verifyTimeoutSeconds))
    .with({ phase: "publish" }, () => PUBLISH_TREE_TIMEOUT_MS)
    .exhaustive();
  const base = {
    taskId: args.task.id,
    image: args.image,
    resourceLimits: args.resourceLimits,
    expiresAt: expiryAfter(workMs, args.taskTtlMs),
    // The install, a suite's own downloads and the push reach out.
    network: "bridge",
  } as const;
  const installed = args.repo.verifyInstallCommand !== null;
  const env = {
    ...(assignment.baseSha !== undefined && { [VERIFY_BASE_ENV]: assignment.baseSha }),
    [VERIFY_CACHE_ENV]: VERIFY_CACHE_DIR,
  };
  return match(session)
    .returnType<SessionSpec>()
    .with({ phase: "stage" }, ({ scratch }) => ({
      ...base,
      worktree,
      scratch: [
        { hostPath: scratch.tree, containerPath: STAGED_TREE_DIR },
        { hostPath: scratch.cache, containerPath: VERIFY_CACHE_DIR },
      ],
      env,
      dockerSocket: false,
    }))
    .with({ phase: "suite" }, ({ scratch }) => ({
      ...base,
      worktree: { hostPath: scratch.tree },
      scratch: [{ hostPath: scratch.cache, containerPath: VERIFY_CACHE_DIR }],
      env: { ...env, ...RYUK_DISABLED_ENV },
      ...(installed ? { network: "none" as const, dockerSocket: false } : { dockerSocket: true }),
    }))
    .with({ phase: "publish" }, ({ askpass }) => ({
      ...base,
      worktree: { ...worktree, readOnly: true },
      askpass: { hostDir: askpass.hostDir, containerDir: askpass.containerDir },
      dockerSocket: false,
    }))
    .exhaustive();
}

/**
 * The `tryResumeTaskSandbox` activity: the task's live root container, if
 * this process started it and it outlives a CLI session. Another instance's is
 * never attached to; the create path removes either.
 */
export async function tryResumeTaskSandbox(
  deps: { sandbox: Pick<SandboxClient, "tryResumeByTaskId"> },
  args: { taskId: string },
): Promise<SandboxSessionState | null> {
  const live = await deps.sandbox.tryResumeByTaskId(args.taskId, {
    minLifeMs: containerLifeMs(CLI_SESSION_TIMEOUT_MS),
  });
  return live?.state ?? null;
}

/**
 * The run's container, iff it is the task's live root container and this
 * process started it (`tryResumeByTaskId` skips another instance's): a
 * container another instance started may still run that instance's execs.
 */
export async function liveRunContainer(
  sandbox: Pick<SandboxClient, "tryResumeByTaskId">,
  taskId: string,
  state: SandboxSessionState,
): Promise<SandboxSession | null> {
  const live = await sandbox.tryResumeByTaskId(taskId);
  if (live === null) return null;
  return live.state.dockerId === state.dockerId ? live : null;
}

/** A run's container that is gone, or that another process instance started. */
export const CONTAINER_NOT_LIVE = {
  reason: "sandbox_not_released",
  detail: "the run's container is gone, or another process instance started it",
} as const;

/** A verify run of the old order, one container for the task's code and the push, open across the upgrade. */
export const SINGLE_VERIFY_CONTAINER_REFUSED = {
  reason: "sandbox_not_released",
  detail: "Cogmo was upgraded while the task was being verified",
} as const;

/**
 * The `releaseTaskSandbox` activity: remove every container labelled with the
 * task, and report whether none is left. Once removal is confirmed it writes
 * `resource_usage.sandbox.deleted_at` while `token` is the row's claimant (a
 * no-op when the task has no sandbox block). A daemon that refuses is logged
 * and leaves the containers to the reaper's passes.
 */
export async function releaseTaskSandbox(
  deps: { runInTx: Transactor; store: CodingStore; sandbox: Pick<SandboxClient, "deleteByTaskId"> },
  args: { taskId: string; token: string },
): Promise<"removed" | "unconfirmed"> {
  const removed = await deps.sandbox.deleteByTaskId(args.taskId).then(
    () => true,
    (deleteErr: unknown) => {
      log.warn({ err: deleteErr, taskId: args.taskId }, "task sandbox removal unconfirmed");
      return false;
    },
  );
  if (!removed) return "unconfirmed";
  await deps.runInTx((tx) =>
    deps.store.setTaskSandboxDeletedAt(tx, args.taskId, args.token, new Date().toISOString()),
  );
  return "removed";
}
