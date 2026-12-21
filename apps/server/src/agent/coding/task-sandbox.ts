/**
 * Task-container wiring shared by the plan, execute and verify
 * orchestrators: the spec a task sandbox is created from, re-attaching to
 * it across step boundaries, and reaping it.
 */

import { err, ok, type Result } from "neverthrow";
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
import type { CodingRun } from "./coding-run.js";
import type { CodingRepoRow, CodingStore, CodingTaskRow } from "./store/index.js";
import type { TaskFailure, WorktreeAssignment } from "./types.js";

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

/** The env, inside the `create-container` body; a token gone since `check-credentials` is a step error. */
export async function loadSandboxEnvOrThrow(
  deps: SandboxAuthDeps,
): Promise<Readonly<Record<string, string>>> {
  const auth = await loadSandboxEnv(deps);
  if (auth.isErr()) throw new Error(auth.error.message);
  return auth.value;
}

/** What `check-credentials` memoizes: the verdict, never a secret. */
type CredentialsVerdict = { kind: "present" } | { kind: "missing"; message: string };

/**
 * The run's credentials gate, ahead of the container it creates: the Claude
 * OAuth token. A miss is the task's `credentials_unavailable` failure.
 * Memoized, so a secret changed later in the run does not change which
 * steps it plans.
 */
export async function checkTaskCredentials(
  run: CodingRun,
  deps: SandboxAuthDeps,
): Promise<Result<void, TaskFailure>> {
  const verdict = await run.stepRun("check-credentials", async (): Promise<CredentialsVerdict> => {
    const auth = await loadSandboxEnv(deps);
    if (auth.isErr()) return { kind: "missing", message: auth.error.message };
    return { kind: "present" };
  });
  return match(verdict)
    .with({ kind: "present" }, () => ok<void, TaskFailure>(undefined))
    .with({ kind: "missing" }, ({ message }) =>
      err<void, TaskFailure>({ reason: "credentials_unavailable", detail: message }),
    )
    .exhaustive();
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
 * Re-attaches to the task sandbox lazily, at most once per invocation:
 * handles can't cross a step boundary, and `sandbox.resume` is a live
 * provider call, so the round-trips scale with container work rather than
 * with replay count. Memoizes the promise, not the resolved handle — two
 * concurrent callers would otherwise both see null and both resume.
 */
export function lazySession(
  sandbox: Pick<SandboxClient, "resume">,
  state: SandboxSessionState,
): () => Promise<SandboxSession> {
  let resumed: Promise<SandboxSession> | null = null;
  return () => {
    resumed ??= sandbox.resume(state);
    return resumed;
  };
}

/**
 * Reaps every sandbox labelled with the task, as a step. Idempotent at the
 * label-index layer, and it sweeps whatever a thrown create left labelled.
 * Errors are swallowed: the sandbox reaper is the backstop.
 */
export async function reapTaskSandbox(
  run: CodingRun,
  sandbox: Pick<SandboxClient, "deleteByTaskId">,
  stepId: string,
): Promise<void> {
  await run.stepRun(stepId, () => sandbox.deleteByTaskId(run.taskId).catch(() => {}));
}

/**
 * The `releaseTaskSandbox` activity: remove every container labelled with the
 * task, and report whether none is left. `stamp` writes
 * `resource_usage.sandbox.deleted_at` once removal is confirmed (a no-op
 * when the task has no sandbox block). A daemon that refuses is logged and
 * leaves the containers to the reaper's TTL pass.
 */
export async function releaseTaskSandbox(
  deps: { runInTx: Transactor; store: CodingStore; sandbox: Pick<SandboxClient, "deleteByTaskId"> },
  args: { taskId: string; stamp: boolean },
): Promise<"removed" | "unconfirmed"> {
  const removed = await deps.sandbox.deleteByTaskId(args.taskId).then(
    () => true,
    (deleteErr: unknown) => {
      log.warn({ err: deleteErr, taskId: args.taskId }, "task sandbox removal unconfirmed");
      return false;
    },
  );
  if (!removed) return "unconfirmed";
  if (args.stamp) {
    await deps.runInTx((tx) =>
      deps.store.setTaskSandboxDeletedAt(tx, args.taskId, new Date().toISOString()),
    );
  }
  return "removed";
}

function ryukEnv(siblings: SandboxCapabilities["siblingContainers"]): Record<string, string> {
  return match(siblings)
    .with("host-proxy", () => ({ ...RYUK_DISABLED_ENV }))
    .with(P.union("sandbox-internal", "unsupported"), () => ({}))
    .exhaustive();
}
