import type { ExecOptions, ExecResult, ExecStreamingHandle } from "./exec.js";
import type { TeardownFence } from "./teardown-fence.js";
import type { ResourceLimits } from "./types.js";

export type {
  ExecExit,
  ExecFailure,
  ExecOptions,
  ExecResult,
  ExecStreamingHandle,
} from "./exec.js";
export { ExecError, execFailureError, unwrapExit } from "./exec.js";
export type { ResourceLimits } from "./types.js";

/** The working tree a session starts with. */
export interface WorktreeSpec {
  /** Host path bind-mounted at `/workspace`. */
  hostPath: string;
  /** Mounts it read-only. Omitted = read-write. */
  readOnly?: boolean;
}

/** A host directory mounted read-write beside the working tree. */
export interface ScratchMountSpec {
  /** Must exist: the create fails on a missing source rather than making one. */
  hostPath: string;
  containerPath: string;
}

/** Persistent per-task scratch volume mounted at the image's home dir. */
export interface HomeVolumeSpec {
  /** Named Docker volume; created on demand by the backend. */
  volumeName: string;
}

/**
 * In-container mount point for the container-tier deps cache. The
 * backend mounts {@link DepsCacheVolumeSpec} here; the skills
 * populator + supervisor read/write here. Single source of truth so
 * the two modules don't drift.
 */
export const DEPS_CACHE_VOLUME_TARGET = "/skill-venvs";

/**
 * Process-wide shared cache volume for container-tier per-lockfile-hash
 * virtualenvs. Mounted read-write at {@link DEPS_CACHE_VOLUME_TARGET}
 * inside the container. Lives across worker recycles + shared across
 * the pool's workers — first task populates a given `<hash>/`; every
 * subsequent task on any worker reads the same `<hash>/.ready` and
 * skips the populate. uv's publish needs the volume's hardlinks and
 * atomic rename.
 */
export interface DepsCacheVolumeSpec {
  /** Named Docker volume; created on demand by the backend. */
  volumeName: string;
}

/** Per-task askpass secrets directory. Backend bind-mounts read-only. */
export interface AskpassSpec {
  hostDir: string;
  containerDir: string;
}

/** Where a session with an egress socket sees its CA bundle. */
export const EGRESS_CA_BUNDLE_TARGET = "/run/cogmo/egress-ca.pem";

/** The session's one route out of a `network: "none"` container. */
export interface EgressSocketSpec {
  /**
   * The Unix socket, on Cogmo's side, that each connection the session makes
   * is piped to, unparsed.
   */
  targetPath: string;
  /**
   * The PEM file, on Cogmo's side, of the CA certificates the session's
   * clients are to trust, mounted read-only at {@link EGRESS_CA_BUNDLE_TARGET}.
   */
  caBundlePath: string;
}

/** Where a session with a read-only root keeps its exec wrappers' group files. */
export const EXEC_GROUPS_TARGET = "/run/cogmo-exec";

/** A tmpfs mount, writable, `nosuid` and `nodev`. */
export interface TmpfsSpec {
  path: string;
  sizeBytes: number;
  uid: number;
  mode: number;
}

/** A read-only root filesystem, and what the session can write beside it. */
export interface ReadOnlyRootSpec {
  tmpfs: ReadonlyArray<TmpfsSpec>;
  /**
   * The tmpfs where the backend's exec wrappers record their process groups.
   * Required, so no session with a read-only root starts without it. It is
   * the uid's alone, so an exec of another `user` records no group and
   * can't be stopped.
   */
  execGroups: { path: typeof EXEC_GROUPS_TARGET; sizeBytes: number; uid: number; mode: 0o700 };
  shmSizeBytes: number;
}

/** Who a session's processes run as, in place of the image's user. */
export interface SessionUser {
  uid: number;
  gid: number;
  /**
   * What the session's processes keep of the capabilities every session
   * drops. Only root holds them: they are cleared for any other uid.
   */
  capabilities: ReadonlyArray<"SETUID" | "SETGID" | "KILL">;
}

/** Logical specification for a brand-new sandbox session. */
export interface SessionSpec {
  /** Logical task id — propagates to backend lineage tracking and labels. */
  taskId: string;
  /** Container image. The backend assumes `ensureImagePresent` has succeeded. */
  image: string;
  resourceLimits: ResourceLimits;
  /** When the session should be reaped if not torn down sooner. */
  expiresAt: Date;
  /**
   * Working tree to materialize. Optional — coding-delegation supplies it,
   * the container tier omits it because skill workers don't run in a checkout.
   */
  worktree?: WorktreeSpec;
  /** Host directories beside the working tree. Optional: coding verify's stage and suite have them. */
  scratch?: ReadonlyArray<ScratchMountSpec>;
  /**
   * Persistent per-task scratch. Optional — coding-delegation uses it to
   * persist the Claude Code CLI's session state across exec calls; skills
   * container omits it because the `recycle` isolation contract forbids state
   * surviving the task.
   */
  homeVolume?: HomeVolumeSpec;
  /**
   * Shared persistent venv cache for container skills. Mounted at
   * `/skill-venvs` inside the container. Same volume passed to every
   * worker in the pool, so cross-worker venv reuse works automatically
   * without coordination beyond the populator's `.ready` marker and
   * rename atomicity. Omit on non-skills sandbox sessions.
   */
  depsCacheVolume?: DepsCacheVolumeSpec;
  askpass?: AskpassSpec;
  /**
   * Process-level env injected at container create time. Used today by
   * coding-delegation to pass `CLAUDE_CODE_OAUTH_TOKEN` (sourced from the
   * encrypted secrets table) into the Claude Code subprocess — see
   * design/coding-delegation.md → Subscription Auth. Values land in the
   * container's process env only; nothing is written to the home volume.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * The session's network. Required, so every caller states it. `"none"`:
   * Local-Docker creates the container with `NetworkMode: none`, so its only
   * interface is loopback; with `dockerSocket`, it can still create a child
   * container on the default bridge through the proxy socket. `"bridge"` is
   * the backend's default network.
   */
  network: "bridge" | "none";
  /**
   * Whether the session reaches a Docker API. Required, so every caller
   * states it. Local-Docker mounts the task's Docker API proxy socket at
   * `/var/run/docker.sock` only when this is `true` and a proxy is
   * configured; with `false`, it registers no proxy scope and mounts nothing.
   */
  dockerSocket: boolean;
  /**
   * Gives the session a Unix socket at `/run/cogmo/egress.sock`, mounted
   * read-only and listening before the container exists, and its CA bundle
   * beside it. `create` refuses it with `network: "bridge"` or a
   * `dockerSocket`, and rejects when the socket cannot be had. The session is
   * torn down if the socket stops accepting while it lives.
   */
  egressSocket?: EgressSocketSpec;
  /**
   * Creates the container with a read-only root, these tmpfs mounts and an
   * IPC namespace of its own. A backend that can't, rejects the create.
   */
  readOnlyRoot?: ReadOnlyRootSpec;
  /** Absent, the image's user with no capability. */
  user?: SessionUser;
}

/**
 * Which container a session is. JSON-serializable: a workflow carries it
 * between activities, which a handle can't cross.
 */
export interface SandboxSessionState {
  taskId: string;
  /** The session's row in `containers`. */
  containerRowId: string;
  dockerId: string;
}

/**
 * One running task environment. Owns the underlying container/sandbox
 * lifetime; teardown goes through `SandboxClient.delete(session)` rather
 * than a method on the session itself (see [design/sandbox.md] →
 * Backend Architecture).
 */
export interface SandboxSession {
  /** What `SandboxClient.resume` re-attaches from. */
  readonly state: SandboxSessionState;

  /** Buffered exec — short commands. See `ExecResult` for size-cap behaviour. */
  exec(cmd: readonly string[], opts?: ExecOptions): Promise<ExecResult>;

  /** Streaming exec — long-running commands or interactive stdin. */
  execStreaming(cmd: readonly string[], opts?: ExecOptions): Promise<ExecStreamingHandle>;
}

/**
 * Backend factory + lifecycle. One instance per Cogmo process; mints
 * `SandboxSession`s for each task.
 */
export interface SandboxClient {
  /** Verify the backend is reachable and configured correctly. Throws on misconfig. */
  healthCheck(): Promise<{ ok: true; runtime: string }>;

  /** Boot-time reconciliation: kill any sessions tagged with a different `cogmo.instance`. */
  reconcileCrashedInstances(currentInstanceId: string): Promise<{ orphansReaped: number }>;

  /** Pull `image` if the daemon lacks it. Idempotent. `signal` aborts a pull. */
  ensureImagePresent(image: string, signal?: AbortSignal): Promise<void>;

  /** Mint a new session per `spec`. */
  create(spec: SessionSpec): Promise<SandboxSession>;

  /**
   * Re-attach to an existing session from its state. Verifies the
   * underlying sandbox is still reachable, throws if it's gone or another
   * process instance started it.
   */
  resume(state: SandboxSessionState): Promise<SandboxSession>;

  /**
   * Discover the live root session (the depth-0 container the
   * orchestrator originally created) for `taskId`, or null when none is
   * currently alive. A container another process instance started is never
   * returned: it may still run that instance's execs. Queries the
   * `containers` table for `depth=0` and inspects the daemon. Child
   * containers spawned by the task (testcontainers etc.) are deliberately
   * ignored — the caller wants the root, not whatever the task spawned
   * underneath it.
   */
  tryResumeByTaskId(taskId: string): Promise<SandboxSession | null>;

  /** Tear down the session and its underlying sandbox (cascade). Idempotent. */
  delete(session: SandboxSession): Promise<void>;

  /**
   * Tear down every session whose state was created with the given
   * `taskId`, regardless of whether the orchestrator still holds a
   * handle. Used at task-failure paths and the reaper. Idempotent. Resolves
   * only once no container of the task is left; rejects otherwise. With a
   * `fence`, every effect, the askpass release included, runs behind it, and
   * a caller that lost the task gets the fence's rejection.
   */
  deleteByTaskId(taskId: string, fence?: TeardownFence): Promise<void>;

  /** Release backend-level resources (close docker connections, listeners). */
  shutdown(): Promise<void>;
}

/**
 * What a caller that mints short-lived sessions and deletes them needs of a
 * client: register's lockfile compile, install, checks and schema import.
 */
export type SessionSandbox = Pick<SandboxClient, "ensureImagePresent" | "create" | "delete">;

export { CogmoSocketProxy } from "./proxy/index.js";
export { LocalDockerSandboxClient } from "./supervisor.js";
export type { TeardownFence } from "./teardown-fence.js";
