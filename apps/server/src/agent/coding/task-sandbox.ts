/**
 * Task-container wiring shared by the coding runs: the spec a task sandbox
 * is created from, re-attaching to it, and releasing it.
 */

import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type {
  AskpassSpec,
  HostPathWorktreeSpec,
  SandboxCapabilities,
  SandboxClient,
  SandboxSession,
  SandboxSessionState,
  SessionSpec,
} from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { loadCodingSandboxEnv } from "./auth.js";
import type { CodingRepoRow, CodingStore, CodingTaskRow } from "./store/index.js";
import type { WorktreeAssignment } from "./types.js";

const log = logger.child({ component: "coding.task-sandbox" });

const HOME_VOLUME_PREFIX = "cogmo-task-home";
export const WORKTREE_DIR_IN_CONTAINER = "/workspace";

/** Carries the assignment's `baseSha` to the skills repo's `.cogmo/verify`. */
const VERIFY_BASE_ENV = "COGMO_VERIFY_BASE";

/**
 * testcontainers' Ryuk reaper needs a host-path bind of the Docker socket,
 * which the Docker API proxy denies, so a backend whose sibling containers go
 * through it (`siblingContainers: "host-proxy"`) turns Ryuk off. The sandbox
 * reaper removes the containers the task starts in its place.
 */
const RYUK_DISABLED_ENV = { TESTCONTAINERS_RYUK_DISABLED: "true" } as const;

/**
 * The `host-path` spec for the task's host worktree, which the backend
 * bind-mounts at `/workspace`. A `git-remote` assignment is an invariant
 * violation: only a terminal row from an earlier release holds one.
 */
export function buildWorktreeSpec(assignment: WorktreeAssignment): HostPathWorktreeSpec {
  if (assignment.type !== "host-path") {
    throw new Error(`a task sandbox needs a host-path assignment, got ${assignment.type}`);
  }
  return { type: "host-path", hostPath: assignment.worktreePath };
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
 * The `sandbox.create` spec for a task container. Call it inside the
 * `create-container` step body: `expiresAt` is stamped from the clock, and
 * the Claude token in `env` must never reach a step's return value. Its env
 * adds `COGMO_VERIFY_BASE` when the assignment has a base, and disables
 * testcontainers' Ryuk on a `host-proxy` backend; every exec in the session
 * inherits both, as it does the Claude token.
 */
export function taskSessionSpec(args: {
  sandbox: Pick<SandboxClient, "capabilities">;
  task: Pick<CodingTaskRow, "id">;
  assignment: WorktreeAssignment;
  askpass: AskpassSpec | undefined;
  image: string;
  resourceLimits: ResourceLimits;
  taskTtlMs: number;
  env: Readonly<Record<string, string>>;
}): SessionSpec {
  const transport = args.sandbox.capabilities.workingTreeTransport;
  return {
    taskId: args.task.id,
    worktree: buildWorktreeSpec(args.assignment),
    // A bind-mount session keeps the task's home on a named volume.
    ...(transport === "bind-mount" && {
      homeVolume: { volumeName: `${HOME_VOLUME_PREFIX}-${args.task.id}` },
    }),
    ...(args.askpass && {
      askpass: { hostDir: args.askpass.hostDir, containerDir: args.askpass.containerDir },
    }),
    image: args.image,
    resourceLimits: args.resourceLimits,
    expiresAt: new Date(Date.now() + args.taskTtlMs),
    env: {
      ...args.env,
      ...(args.assignment.baseSha !== undefined && {
        [VERIFY_BASE_ENV]: args.assignment.baseSha,
      }),
      ...ryukEnv(args.sandbox.capabilities.siblingContainers),
    },
    // The coding CLI reaches its provider, the git remote and package indexes.
    network: "bridge",
    // The repo under work may start containers (testcontainers, compose).
    dockerSocket: true,
  };
}

/**
 * The `tryResumeTaskSandbox` activity: the task's live root container, if
 * this process started it. Another instance's is never attached to; the
 * create path removes it.
 */
export async function tryResumeTaskSandbox(
  deps: { sandbox: Pick<SandboxClient, "tryResumeByTaskId"> },
  args: { taskId: string },
): Promise<SandboxSessionState | null> {
  return (await deps.sandbox.tryResumeByTaskId(args.taskId))?.state ?? null;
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

function ryukEnv(siblings: SandboxCapabilities["siblingContainers"]): Record<string, string> {
  return match(siblings)
    .with("host-proxy", () => ({ ...RYUK_DISABLED_ENV }))
    .with(P.union("sandbox-internal", "unsupported"), () => ({}))
    .exhaustive();
}
