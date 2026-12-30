import { randomUUID } from "node:crypto";
import { type Duplex, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import type Docker from "dockerode";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { cleanupAskpass } from "./askpass.js";
import { taskSliceName } from "./cgroup-parent.js";
import {
  type ContainerInspect,
  type DockerContainer,
  type DockerExec,
  type DockerFacade,
  statusCodeOf,
} from "./docker-facade.js";
import { type EgressSocket, EgressSockets, removeEgressSocketInstance } from "./egress-sockets.js";
import type { ExecOptions, ExecResult, ExecStreamingHandle } from "./exec.js";
import { type ExecBackend, type ExecSink, type ExecStarted, runExec } from "./exec-run.js";
import type { ExecStreamName } from "./exec-state.js";
import type {
  SandboxClient,
  SandboxSession,
  SandboxSessionState,
  SessionSpec,
  TmpfsSpec,
} from "./index.js";
import { DEPS_CACHE_VOLUME_TARGET, EGRESS_CA_BUNDLE_TARGET, EXEC_GROUPS_TARGET } from "./index.js";
import { killAndRemoveContainer } from "./kill-and-remove-container.js";
import {
  LABEL_INSTANCE,
  LABEL_MANAGED,
  LABEL_ROOT_TASK,
  MANAGED_FILTER,
  SKILLS_VENVS_VOLUME_LABEL,
} from "./labels.js";
import { markContainerRunning } from "./mark-container-running.js";
import type { CogmoSocketProxy } from "./proxy/index.js";
import {
  type ReapContainerDeps,
  reapContainer,
  reapDiscoveredContainer,
  recordContainerReaped,
} from "./reap-container.js";
import { reapDiscoveredNetwork, reapNetwork } from "./reap-network.js";
import {
  boundedDaemonCall,
  countRemoved,
  logReapError,
  REAPER_LOCK_WAIT_MS,
  storeCall,
} from "./reap-sandbox-object.js";
import { reapListedVolume, reapVolume } from "./reap-volume.js";
import { assertRuntimeAvailable, OCI_RUNTIME } from "./runtime.js";
import { type ContainerRow, isCreatedObject, type SandboxStore } from "./store/index.js";
import { fencedDocker, type TeardownFence } from "./teardown-fence.js";
import { AdmittedResourceLimitsSchema, type ContainerLabels } from "./types.js";
import type { VolumeNameLock } from "./volume-name-lock.js";

// Dockerode's `Container.create` accepts `Mounts` typed as `MountSettings[]`.
// We need the type alias to construct the spec without pulling in the full
// `Docker` namespace at the value position.
type DockerodeMountSettings = Docker.MountSettings;

const log = logger.child({ component: "sandbox" });

/** How long a delete waits in all for other paths' removals to finish, and how often it looks. */
const REMOVAL_CONFIRM_MS = 20_000;
const REMOVAL_CONFIRM_INTERVAL_MS = 500;

/** Whether the daemon answers 404 for the container within `ms`; any other answer, or none, is no. */
async function inspectsGone(docker: DockerFacade, dockerId: string, ms: number): Promise<boolean> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unanswered = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(false);
    }, ms);
  });
  const answered = docker
    .getContainer(dockerId)
    .inspect({ abortSignal: controller.signal })
    .then(
      () => false,
      (error: unknown) => statusCodeOf(error) === 404,
    );
  try {
    return await Promise.race([answered, unanswered]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The containers in `dockerIds` not confirmed gone within one 20-second
 * deadline, which caps every inspect and every wait between them.
 */
async function confirmContainersGone(
  docker: DockerFacade,
  dockerIds: ReadonlyArray<string>,
): Promise<string[]> {
  // The monotonic clock: a wall-clock adjustment must not move the deadline.
  const deadline = performance.now() + REMOVAL_CONFIRM_MS;
  let left = [...dockerIds];
  while (left.length > 0 && deadline - performance.now() > 0) {
    const remaining = deadline - performance.now();
    const answers = await Promise.all(
      left.map(async (dockerId) => ({
        dockerId,
        gone: await inspectsGone(docker, dockerId, remaining),
      })),
    );
    left = answers.filter((a) => !a.gone).map((a) => a.dockerId);
    const wait = Math.min(REMOVAL_CONFIRM_INTERVAL_MS, deadline - performance.now());
    if (left.length > 0 && wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return left;
}

const LABEL_PARENT = "cogmo.parent";
const LABEL_DEPTH = "cogmo.depth";

/** Buffered-exec output cap per stream. Configurable via env later if needed. */
const EXEC_BUFFER_LIMIT_BYTES = 1024 * 1024;

/** How long an exec whose output ended may take to be reaped before it has no exit code. */
const EXIT_POLL_BUDGET_MS = 2_000;
const EXIT_POLL_FIRST_DELAY_MS = 20;
const EXIT_POLL_MAX_DELAY_MS = 250;

interface CreateOptions {
  docker: DockerFacade;
  store: SandboxStore;
  runInTx: Transactor;
  /** The current Cogmo instance id. Stamped into every container's `cogmo.instance` label. */
  instanceId: string;
  /** The process's volume name lock, shared by the Local-Docker client and the reaper. */
  volumeNameLock: VolumeNameLock;
  /**
   * Optional socket proxy. When provided, every session created with
   * `dockerSocket` gets its own per-task Unix socket bind-mounted at
   * `/var/run/docker.sock`; child container creation from inside the task
   * (testcontainers, `docker compose`) flows through the proxy so labels +
   * runtime + cgroup parent are injected automatically.
   */
  proxy?: CogmoSocketProxy;
  /**
   * Optional host root for per-task `GIT_ASKPASS` material. When set,
   * `delete` calls `cleanupAskpass({ baseDir, taskId })` in the
   * `try/finally` — even tasks that never provisioned askpass material
   * get a no-op recursive remove on a non-existent directory.
   */
  askpassBaseDir?: string;
  /**
   * Host directory of the backend's sockets. Sessions with an `egressSocket`
   * get theirs under it, in `egress/<instance>/`; without it, `create`
   * refuses them.
   */
  socketDir?: string;
}

const HOME_VOLUME_TARGET = "/home/vscode";
/** Where a task container sees its proxy socket, the path Docker clients dial by default. */
const DOCKER_SOCKET_TARGET = "/var/run/docker.sock";
/** Where a session sees its egress socket. */
const EGRESS_SOCKET_TARGET = "/run/cogmo/egress.sock";
/** Where exec wrappers record their groups in a session whose root is writable. */
const DEFAULT_EXEC_GROUPS_DIR = "/tmp";

/** Docker's `HostConfig.Tmpfs` options for one mount. */
function tmpfsOptions(mount: TmpfsSpec, exec: "exec" | "noexec"): string {
  return `rw,${exec},nosuid,nodev,size=${mount.sizeBytes},uid=${mount.uid},mode=${mount.mode.toString(8)}`;
}

/** The `HostConfig` of a session's read-only root. */
function readOnlyRootConfig({
  tmpfs,
  execGroups,
  shmSizeBytes,
}: NonNullable<SessionSpec["readOnlyRoot"]>) {
  return {
    ReadonlyRootfs: true,
    Tmpfs: {
      ...Object.fromEntries(tmpfs.map((mount) => [mount.path, tmpfsOptions(mount, "exec")])),
      [execGroups.path]: tmpfsOptions(execGroups, "noexec"),
    },
    ShmSize: shmSizeBytes,
    IpcMode: "private",
  };
}

/** Where a container found again records its exec groups. */
function execGroupsDirOf({ HostConfig }: ContainerInspect): string {
  return HostConfig?.Tmpfs?.[EXEC_GROUPS_TARGET] === undefined
    ? DEFAULT_EXEC_GROUPS_DIR
    : EXEC_GROUPS_TARGET;
}

/**
 * Local-Docker backend. Spawns task containers as siblings on the host
 * Docker daemon under {@link OCI_RUNTIME}, the daemon running
 * rootless (design/sandbox.md → Runtime). Slice-3 features (proxy, cgroup
 * parent, askpass) wired in optionally; the reaper runs as a scheduled
 * function of its own, not on this client.
 */
export class LocalDockerSandboxClient implements SandboxClient {
  #docker: DockerFacade;
  #store: SandboxStore;
  #runInTx: Transactor;
  #instanceId: string;
  #volumeNameLock: VolumeNameLock;
  #proxy?: CogmoSocketProxy;
  #askpassBaseDir?: string;
  #socketDir?: string;
  #egressSockets?: EgressSockets;

  private constructor(opts: CreateOptions) {
    this.#docker = opts.docker;
    this.#store = opts.store;
    this.#runInTx = opts.runInTx;
    this.#instanceId = opts.instanceId;
    this.#volumeNameLock = opts.volumeNameLock;
    if (opts.proxy) this.#proxy = opts.proxy;
    if (opts.askpassBaseDir) this.#askpassBaseDir = opts.askpassBaseDir;
    if (opts.socketDir) {
      this.#socketDir = opts.socketDir;
      this.#egressSockets = new EgressSockets({
        socketDir: opts.socketDir,
        instanceId: opts.instanceId,
      });
    }
  }

  static async create(opts: CreateOptions): Promise<LocalDockerSandboxClient> {
    await assertRuntimeAvailable(opts.docker);
    return new LocalDockerSandboxClient(opts);
  }

  async healthCheck(): Promise<{ ok: true; runtime: string }> {
    await assertRuntimeAvailable(this.#docker);
    return { ok: true, runtime: OCI_RUNTIME };
  }

  /**
   * Inspect the image; pull if not present locally. The first lookup costs
   * one daemon round-trip; subsequent calls hit the same fast path.
   * Concurrent callers on the same image race harmlessly — the daemon
   * deduplicates pulls.
   */
  async ensureImagePresent(image: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.#docker.getImage(image).inspect();
      return;
    } catch (err) {
      const statusCode = statusCodeOf(err);
      if (statusCode !== 404) throw err;
    }
    log.info({ image }, "image not present locally — pulling");
    const stream = await this.#docker.pull(image, signal ? { abortSignal: signal } : {});
    await new Promise<void>((resolve, reject) => {
      this.#docker.modem.followProgress(stream, (e: Error | null) => (e ? reject(e) : resolve()));
    });
    log.info({ image }, "image pull complete");
  }

  async reconcileCrashedInstances(currentInstanceId: string): Promise<{ orphansReaped: number }> {
    if (currentInstanceId !== this.#instanceId) {
      throw new Error(
        `reconcileCrashedInstances called with mismatching instance id: ${currentInstanceId} vs ${this.#instanceId}`,
      );
    }
    // Reap only containers whose stamped instance id is a known row in this
    // store. `cogmo.managed=true` alone matches any concurrent deployment
    // sharing the daemon; the store membership check scopes the reap to one
    // deployment (a shared DB → all stale instances, an isolated DB → none).
    const knownInstances = await this.#runInTx((tx) => this.#store.listLiveInstances(tx));
    const reapTargets = new Set(
      knownInstances.map((i) => i.id).filter((id) => id !== currentInstanceId),
    );
    if (reapTargets.size === 0) return { orphansReaped: 0 };
    // Reconcile cleans up only after a successful listing. A failed one
    // reaps nothing and leaves the instance rows open, for the next boot's
    // reconcile to retry.
    const listed = await boundedDaemonCall((abortSignal) =>
      this.#docker.listContainers({ all: true, filters: MANAGED_FILTER, abortSignal }),
    );
    if (listed.isErr()) {
      log.warn({ err: listed.error.error }, "reconcile: docker.listContainers failed");
      return { orphansReaped: 0 };
    }
    let reaped = 0;
    for (const c of listed.value) {
      const stamped = c.Labels?.[LABEL_INSTANCE];
      if (!stamped || !reapTargets.has(stamped)) continue;
      log.warn({ dockerId: c.Id, stampedInstance: stamped }, "reaping orphan container");
      const row = await this.#runInTx((tx) => this.#store.getContainerByDockerId(tx, c.Id));
      const outcome = await reapDiscoveredContainer(this.#reapDeps(), {
        dockerId: c.Id,
        row,
        reason: "crash_reconcile",
        at: new Date(),
      });
      // A removal still in progress leaves the row live: the reaper's TTL,
      // orphan and stale passes retry it.
      reaped += outcome.match(
        (removal) =>
          match(removal)
            .with("gone", () => 1)
            .with("removal_in_progress", () => 0)
            .exhaustive(),
        (e) => {
          log.warn({ err: e.error, op: e.op, dockerId: c.Id }, "reconcile: kill+remove failed");
          return 0;
        },
      );
    }
    // Networks and volumes after the containers, so endpoints and mounts are gone first.
    reaped += await this.#reconcileNetworks(reapTargets);
    reaped += await this.#reconcileVolumes(reapTargets);
    // Close the instance rows this pass targeted. A crashed instance keeps
    // `stopped_at` NULL (shutdown leaves it open when a teardown did not
    // finish), and the reaper's orphan pass counts an open instance as live,
    // so a container this pass could not kill is retried by that pass only
    // once its instance row is closed. This assumes one `cogmo serve` per
    // database: a second live process's row is closed too, and the orphan
    // pass then kills every container it creates.
    await this.#runInTx((tx) => this.#store.closeInstances(tx, [...reapTargets]));
    if (this.#socketDir !== undefined) {
      for (const instanceId of reapTargets) {
        await removeEgressSocketInstance(this.#socketDir, instanceId).catch((err: unknown) => {
          log.warn(
            { err, instanceId },
            "reconcile: egress sockets not removed, leaving them to the orphan pass",
          );
        });
      }
    }
    return { orphansReaped: reaped };
  }

  async create(spec: SessionSpec): Promise<SandboxSession> {
    if (spec.egressSocket === undefined) return this.#createSession(spec, null);
    const { taskId } = spec;
    if (spec.network !== "none") {
      throw new Error(`task ${taskId} asks for an egress socket beside a network`);
    }
    if (spec.dockerSocket) {
      // A child container may have a network, which the session could use.
      throw new Error(`task ${taskId} asks for an egress socket beside the Docker API`);
    }
    if (this.#egressSockets === undefined) {
      throw new Error(`task ${taskId} asks for an egress socket and no socket directory is set`);
    }
    // Taken before the first await: what was checked is what is created.
    const checked: SessionSpec = { ...spec, network: "none", dockerSocket: false };
    const { targetPath, caBundlePath } = spec.egressSocket;
    const opened = await this.#egressSockets.open(taskId, targetPath);
    if (opened.isErr()) {
      // `create`'s contract is a rejection.
      throw match(opened.error)
        .with(
          { kind: "bind_failed" },
          ({ error }) =>
            new Error(`task ${taskId}'s egress socket could not be bound`, { cause: error }),
        )
        .with({ kind: "closed" }, () => new Error(`task ${taskId}'s egress socket was closed`))
        .exhaustive();
    }
    const egress = opened.value;
    try {
      return await this.#createSession(checked, { socket: egress, caBundlePath });
    } catch (err) {
      // The container is gone by now, as far as the rollback could remove it.
      await egress.close().catch((closeErr: unknown) => {
        log.warn({ err: closeErr, taskId }, "egress socket close failed during create rollback");
      });
      throw err;
    }
  }

  /** `create`, with the egress socket it opened for the session, if it asked for one. */
  async #createSession(
    spec: SessionSpec,
    egress: { socket: EgressSocket; caBundlePath: string } | null,
  ): Promise<SandboxSession> {
    const limits = AdmittedResourceLimitsSchema.safeParse(spec.resourceLimits);
    if (!limits.success) {
      throw new Error(
        `task ${spec.taskId} has invalid resource limits: ${z.prettifyError(limits.error)}`,
      );
    }
    const labels: ContainerLabels = {
      [LABEL_MANAGED]: "true",
      [LABEL_INSTANCE]: this.#instanceId,
      [LABEL_ROOT_TASK]: spec.taskId,
      [LABEL_PARENT]: "",
      [LABEL_DEPTH]: "0",
    };

    // Every container in the task tree gets pinned under a shared systemd
    // slice. Docker creates the slice on demand; the proxy injects the
    // same slice name on every child create so siblings land in the same
    // subtree. Per-leaf limits (NanoCpus / Memory / PidsLimit) cap the
    // task container directly; aggregate-budget enforcement at the slice
    // level is deferred.
    const cgroupParent = taskSliceName(spec.taskId);

    // A session without `dockerSocket` gets no proxy scope. A failed create
    // releases only the registration it got, by its socket path: scopes are
    // keyed by task id, which a salvage session shares with its coding task,
    // and the task may have registered again on a newer socket meanwhile.
    const proxy = spec.dockerSocket ? this.#proxy : undefined;

    // Pre-allocate the proxy socket so the task container can mount it at
    // `/var/run/docker.sock` from the moment it starts. The task container
    // has no row yet — register with no anchor, then `anchorTask` below once
    // the row exists.
    const registration: ProxyRegistration | null = proxy
      ? {
          proxy,
          socketPath: await proxy.registerTask({
            taskId: spec.taskId,
            anchor: null,
            parentDepth: 0,
            cgroupParent,
            instanceId: this.#instanceId,
            resourceLimits: spec.resourceLimits,
            ttlExpiresAt: spec.expiresAt,
          }),
        }
      : null;

    const binds: string[] = [];
    if (spec.worktree) {
      binds.push(`${spec.worktree.hostPath}:/workspace${spec.worktree.readOnly ? ":ro" : ""}`);
    }
    if (spec.askpass) {
      // Read-only — the in-container helper only `cat`s the secret file.
      binds.push(`${spec.askpass.hostDir}:${spec.askpass.containerDir}:ro`);
    }

    // Home volume mounted at /home/vscode — coding-delegation contract:
    // task images run as user `vscode` (devbase inherits this from
    // mcr.microsoft.com/devcontainers/base:ubuntu-24.04). The container tier
    // omits the home volume entirely. When custom devcontainer support
    // grows, the mount target needs to become image-declared.
    const mounts: DockerodeMountSettings[] = [];
    if (registration) {
      // A mount, not a `Binds` entry: the daemon refuses the create when the
      // socket is gone, a registration torn down since `registerTask`,
      // where a bind would have it create a directory at the socket's path
      // when the container starts (checked on Docker 29.9.3).
      mounts.push({ Type: "bind", Source: registration.socketPath, Target: DOCKER_SOCKET_TARGET });
    }
    if (egress) {
      // A mount for the same reason, which bars the container from replacing
      // or unlinking the socket. Read-only bars a `chmod`, not a connection.
      mounts.push(
        {
          Type: "bind",
          Source: egress.socket.path,
          Target: EGRESS_SOCKET_TARGET,
          ReadOnly: true,
        },
        {
          Type: "bind",
          Source: egress.caBundlePath,
          Target: EGRESS_CA_BUNDLE_TARGET,
          ReadOnly: true,
        },
      );
    }
    for (const { hostPath, containerPath } of spec.scratch ?? []) {
      // A mount for the same reason: a missing source is refused.
      mounts.push({ Type: "bind", Source: hostPath, Target: containerPath });
    }
    if (spec.homeVolume) {
      mounts.push({
        Type: "volume",
        Source: spec.homeVolume.volumeName,
        Target: HOME_VOLUME_TARGET,
      });
    }
    if (spec.dependencyCache) {
      // The daemon creates a missing volume with these options, and leaves
      // an existing one, its labels included, as it is. A new volume takes
      // the mount point's owner from the image, on a read-only mount too.
      mounts.push({
        Type: "volume",
        Source: spec.dependencyCache.volume,
        Target: DEPS_CACHE_VOLUME_TARGET,
        ReadOnly: spec.dependencyCache.readOnly,
        VolumeOptions: {
          NoCopy: false,
          Labels: { [SKILLS_VENVS_VOLUME_LABEL.name]: SKILLS_VENVS_VOLUME_LABEL.value },
          DriverConfig: { Name: "local", Options: {} },
        },
      });
    }

    // Process-level env (e.g. `CLAUDE_CODE_OAUTH_TOKEN` for the Claude Code
    // backend). Lives on the container's process env only — never written to
    // the home volume, never persisted on the container row.
    //
    // INVARIANT: only `spec.env` lands here. Do NOT forward host `process.env`
    // entries into the container — `ANTHROPIC_API_KEY` outranks
    // `CLAUDE_CODE_OAUTH_TOKEN` in Claude Code's auth precedence (see
    // design/coding-delegation.md → Subscription Auth → "Why not
    // ANTHROPIC_API_KEY"), so a forward-everything change would silently
    // bill the user's Console account instead of their Max/Pro subscription.
    const envList = spec.env ? Object.entries(spec.env).map(([k, v]) => `${k}=${v}`) : undefined;

    let container: DockerContainer;
    try {
      container = await this.#docker.createContainer({
        Image: spec.image,
        // Hold the container open so we can `exec` claude/codex/python
        // into it on demand. The CLI runs as a transient exec rather
        // than as PID 1.
        Entrypoint: ["/bin/sleep"],
        Cmd: ["infinity"],
        Tty: false,
        OpenStdin: false,
        // WorkingDir defaults to /workspace when a worktree is bound;
        // falls back to the image's own default when omitted.
        ...(spec.worktree && { WorkingDir: "/workspace" }),
        ...(envList && { Env: envList }),
        ...(spec.user && { User: `${spec.user.uid}:${spec.user.gid}` }),
        Labels: labels,
        HostConfig: {
          Runtime: OCI_RUNTIME,
          CgroupParent: cgroupParent,
          Binds: binds,
          Mounts: mounts,
          NanoCpus: Math.round(spec.resourceLimits.cpus * 1_000_000_000),
          Memory: spec.resourceLimits.memory_bytes,
          PidsLimit: spec.resourceLimits.pids,
          NetworkMode: spec.network,
          AutoRemove: false,
          // A session needs no capability but those its spec names. Under
          // no-new-privileges neither sudo nor a setuid binary gains one, and
          // the proxy refuses an exec into this container that names a
          // non-empty `User` (design/sandbox.md → Runtime → Hardening).
          SecurityOpt: ["no-new-privileges"],
          CapDrop: ["ALL"],
          ...(spec.user && { CapAdd: [...spec.user.capabilities] }),
          ...(spec.readOnlyRoot && readOnlyRootConfig(spec.readOnlyRoot)),
        },
      });
    } catch (err) {
      await releaseProxyScope(registration, spec.taskId);
      throw err;
    }

    let containerRow: ContainerRow;
    try {
      containerRow = await this.#runInTx((tx) =>
        this.#store.insertContainer(tx, {
          dockerId: container.id,
          parentId: null,
          rootTaskId: spec.taskId,
          depth: 0,
          image: spec.image,
          runtime: OCI_RUNTIME,
          labels,
          resourceLimits: spec.resourceLimits,
          ttlExpiresAt: spec.expiresAt,
          instanceId: this.#instanceId,
        }),
      );
    } catch (err) {
      // The daemon has the container but no row records it. Remove it here;
      // should that fail, the reaper's orphan pass removes a container with
      // no row once its grace window has passed.
      log.error({ err, dockerId: container.id }, "container row insert failed, removing");
      const removed = await killAndRemoveContainer(this.#docker, container.id);
      removed.match(
        () => undefined,
        (e) =>
          log.warn(
            { err: e.error, op: e.op, dockerId: container.id },
            "removing the rowless container failed",
          ),
      );
      await releaseProxyScope(registration, spec.taskId);
      throw err;
    }

    if (registration) {
      // The anchor reaches only the registration this create mounted, so a
      // newer registration of the task is never anchored to this container.
      const anchored = registration.proxy.anchorTask(spec.taskId, registration.socketPath, {
        rowId: containerRow.id,
        dockerId: container.id,
      });
      if (anchored.isErr()) {
        // The registration was torn down between the insert and here: its
        // socket is gone, and no other one would be mounted. The container
        // goes, and there is no session to hand back.
        await this.#reapAbandoned(containerRow.id, container.id);
        throw new Error(`task ${spec.taskId} was torn down while its container was created`);
      }
    }

    try {
      await container.start();
    } catch (err) {
      log.error({ err, dockerId: container.id }, "container start failed, removing");
      // The start error is the one the caller gets, and the proxy scope is
      // released whatever the reap does: a daemon refusal comes back as a
      // value, and a DB failure in the transition is caught here for the
      // same reason.
      try {
        const reaped = await reapContainer(this.#reapDeps(), {
          id: containerRow.id,
          dockerId: container.id,
          reason: "start_failed",
          at: new Date(),
        });
        reaped.match(
          () => undefined,
          (e) =>
            log.warn(
              { err: e.error, op: e.op, dockerId: container.id },
              "reaping the unstarted container failed",
            ),
        );
      } catch (reapErr) {
        log.warn(
          { err: reapErr, dockerId: container.id },
          "reaping the unstarted container failed",
        );
      }
      await releaseProxyScope(registration, spec.taskId);
      throw err;
    }

    const started = await markContainerRunning(
      { store: this.#store, runInTx: this.#runInTx },
      { id: containerRow.id, dockerId: container.id, at: new Date() },
    );
    await match(started)
      .with({ kind: "transitioned" }, async () => {})
      .with({ kind: "stale" }, async ({ status }) => {
        // Another path finished the row while the daemon was starting the
        // container: a reaper pass or a cascade reaped it, or the stale pass
        // found it missing. The container this call started goes too — no
        // pass looks at a terminal row again — and there is no session to
        // hand back. `create` is the `SandboxClient` boundary, whose failure
        // channel is a rejection.
        const removed = await killAndRemoveContainer(this.#docker, container.id);
        removed.match(
          () => undefined,
          (e) =>
            log.warn(
              { err: e.error, op: e.op, dockerId: container.id },
              "removing the container of a finished row failed",
            ),
        );
        await releaseProxyScope(registration, spec.taskId);
        throw new Error(`container ${container.id} was ${status} before it finished starting`);
      })
      .exhaustive();

    if (egress) {
      if (!egress.socket.isListening()) {
        // The acceptor ended, or the task was torn down, while its container
        // was created: a session without its socket is not handed back.
        await this.#reapAbandoned(containerRow.id, container.id);
        await releaseProxyScope(registration, spec.taskId);
        throw new Error(
          `task ${spec.taskId} lost its egress socket while its container was created`,
        );
      }
      egress.socket.onLost(() => {
        // The mount holds the socket the acceptor listened on, so a new one
        // would not reach the container.
        this.deleteByTaskId(spec.taskId).catch((err: unknown) => {
          log.warn({ err, taskId: spec.taskId }, "tearing down a session without egress failed");
        });
      });
    }

    return this.#wrapSession(
      { taskId: spec.taskId, containerRowId: containerRow.id, dockerId: container.id },
      spec.readOnlyRoot?.execGroups.path ?? DEFAULT_EXEC_GROUPS_DIR,
    );
  }

  async resume(state: SandboxSessionState): Promise<SandboxSession> {
    // Verifies the container is still present on the daemon — bare
    // construction would silently produce a session whose exec calls
    // would 404.
    const inspected = await this.#docker.getContainer(state.dockerId).inspect();
    const row = await this.#runInTx((tx) => this.#store.getContainerByDockerId(tx, state.dockerId));
    if (!row) {
      throw new Error(`resume: no DB row for docker id ${state.dockerId}`);
    }
    // As `tryResumeByTaskId`: another instance's container may still run its
    // execs, and boot's crash reconcile may be about to kill it.
    if (row.instanceId !== this.#instanceId) {
      throw new Error(`resume: container ${state.dockerId} belongs to another instance`);
    }
    return this.#wrapSession(state, execGroupsDirOf(inspected));
  }

  async tryResumeByTaskId(
    taskId: string,
    opts?: { minLifeMs: number },
  ): Promise<SandboxSession | null> {
    const rows = await this.#runInTx((tx) => this.#store.listContainersForTask(tx, taskId));
    if (rows.length === 0) return null;
    // Filter to depth=0 — the contract is "root session", not "any
    // descendant". Children (testcontainers, docker compose siblings)
    // share `rootTaskId` for cascade-reap purposes; a task that
    // spawned them must not resume into one of them.
    // `listContainersForTask` returns DESC depth so iterate filtered.
    for (const row of rows) {
      if (row.depth !== 0) continue;
      // Skip rows the supervisor already marked terminal — the
      // container won't be coming back. `starting` stays in scope
      // because rows are inserted in that state before Docker reports
      // running; a fast follow-up could find it mid-bring-up.
      if (row.status !== "running" && row.status !== "starting") continue;
      // A container another process instance started may still run that
      // instance's execs, so it is never attached to; the caller removes it.
      if (row.instanceId !== this.#instanceId) continue;
      if (opts !== undefined && row.ttlExpiresAt.getTime() < Date.now() + opts.minLifeMs) continue;
      try {
        const inspected = await this.#docker.getContainer(row.dockerId).inspect();
        if (inspected.State.Status !== "running") continue;
        return this.#wrapSession(
          { taskId, containerRowId: row.id, dockerId: row.dockerId },
          execGroupsDirOf(inspected),
        );
      } catch (err) {
        // 404 = container gone (reaper got it); skip to the next
        // candidate or fall through to "no live session".
        const statusCode = statusCodeOf(err);
        if (statusCode !== 404) throw err;
      }
    }
    return null;
  }

  async delete(session: SandboxSession): Promise<void> {
    await this.deleteByTaskId(session.state.taskId);
  }

  async deleteByTaskId(taskId: string, fence?: TeardownFence): Promise<void> {
    const deps = this.#reapDeps(fence);
    await fence?.check();
    // The one these containers have: a later session of the task has its own.
    const egress = this.#egressSockets?.current(taskId);
    // The proxy goes first: it stops taking requests, then waits for the
    // container creates in flight, so a child the daemon has created has
    // its row before the cascade below lists the task's rows. A failure is
    // logged, not raised: the cascade still has to run.
    if (this.#proxy) {
      await this.#proxy.unregisterTask(taskId).catch((err: unknown) => {
        log.warn({ err, taskId }, "proxy unregisterTask failed during delete");
      });
    }
    try {
      const rows = await deps.runInTx((tx) => this.#store.listContainersForTask(tx, taskId));
      // Cascade order: deepest first, so a parent isn't reaped while a
      // child still depends on it.
      const ordered = [...rows].sort((a, b) => b.depth - a.depth);
      // The first container the daemon refused stops the containers' cascade;
      // the networks and volumes are reaped all the same.
      let refused: { error: unknown } | undefined;
      // Containers another path (the reaper, boot's crash reconcile) is still
      // removing keep their rows: the delete waits for each to be confirmed
      // gone, then reaps its row, and resolves only once none is left.
      const removing: ContainerRow[] = [];
      for (const row of ordered) {
        if (row.status === "reaped") continue;
        const reaped = await reapContainer(deps, {
          id: row.id,
          dockerId: row.dockerId,
          reason: "cascade",
          at: new Date(),
        });
        if (reaped.isErr()) {
          refused = { error: reaped.error.error };
          break;
        }
        match(reaped.value)
          .with({ kind: "removal_in_progress" }, () => removing.push(row))
          .with({ kind: "transitioned" }, { kind: "stale" }, () => undefined)
          .exhaustive();
      }
      const surviving = await this.#reapOnceGone(deps, removing);
      const unread = await this.#cascadeNetworksAndVolumes(deps, taskId);
      // `deleteByTaskId` is the `SandboxClient` boundary, whose contract is
      // a rejection; the daemon's error is rethrown as it came, once, here.
      if (refused !== undefined) throw refused.error;
      if (surviving.length > 0) {
        throw new Error(
          `cascade: task ${taskId}'s containers ${surviving.join(", ")} not confirmed gone`,
        );
      }
      if (unread.length > 0) {
        throw new Error(`cascade: task ${taskId}'s ${unread.join(" and ")} rows unread`);
      }
    } finally {
      // Wipe per-task askpass material. Idempotent — a missing directory
      // is a no-op. Failure is logged inside `cleanupAskpass`, so only the
      // fence throws out of the finally: the material is another run's then.
      await fence?.check();
      if (this.#askpassBaseDir) {
        cleanupAskpass({ baseDir: this.#askpassBaseDir, rootTaskId: taskId });
      }
      // After the containers. One the cascade could not remove loses its
      // egress all the same: nothing holds its session any longer.
      await egress?.close().catch((err: unknown) => {
        log.warn({ err, taskId }, "closing the egress socket failed during delete");
      });
    }
  }

  async shutdown(): Promise<void> {
    // dockerode holds no persistent connections. The proxy holds Unix
    // socket listeners — close so the socket files unlink and orphan
    // sockets don't pile up across Cogmo restarts.
    if (this.#proxy) {
      await this.#proxy.close().catch((err: unknown) => {
        log.warn({ err }, "proxy close failed during shutdown");
      });
    }
    await this.#egressSockets?.closeAll().catch((err: unknown) => {
      log.warn({ err }, "closing the egress sockets failed during shutdown");
    });
  }

  /**
   * Waits for each row's container to be confirmed gone, then moves its row
   * to `reaped`; returns the docker ids still left, whose rows stay live for a
   * later pass.
   */
  async #reapOnceGone(
    deps: ReapContainerDeps,
    rows: ReadonlyArray<ContainerRow>,
  ): Promise<string[]> {
    const left = new Set(
      await confirmContainersGone(
        this.#docker,
        rows.map((r) => r.dockerId),
      ),
    );
    const gone = rows.filter((r) => !left.has(r.dockerId));
    for (const row of gone) {
      await recordContainerReaped(deps, {
        id: row.id,
        dockerId: row.dockerId,
        reason: "cascade",
        at: new Date(),
      });
    }
    return [...left];
  }

  /** Reap a container whose task was torn down while `create` made it; a failure is logged. */
  async #reapAbandoned(rowId: string, dockerId: string): Promise<void> {
    const reaped = await reapContainer(this.#reapDeps(), {
      id: rowId,
      dockerId,
      reason: "cascade",
      at: new Date(),
    });
    reaped.match(
      () => undefined,
      (e) =>
        log.warn(
          { err: e.error, op: e.op, dockerId },
          "reaping a torn-down task's container failed",
        ),
    );
  }

  /**
   * The cascade's networks and volumes, keyed on `root_task_id` across
   * instances, after the task's containers. A volume waits for its name's
   * lock however long its holder takes. `in_use` and an `Err` leave the row
   * `created` and are logged: a row of this instance is the TTL pass's then.
   * A failed read of one kind's rows is logged, the other kind is still
   * reaped, and the kinds left unread are returned for the caller to reject.
   */
  async #cascadeNetworksAndVolumes(
    deps: ReapContainerDeps,
    taskId: string,
  ): Promise<Array<"network" | "volume">> {
    const unread: Array<"network" | "volume"> = [];
    const networks = await storeCall(deps.runInTx, (tx) =>
      this.#store.listNetworksForTask(tx, taskId),
    );
    if (networks.isErr()) {
      logReapError(networks.error, taskId, "cascade: network rows unread");
      unread.push("network");
    }
    for (const row of networks.unwrapOr([])) {
      if (!isCreatedObject(row)) continue;
      const outcome = await reapNetwork(deps, {
        id: row.id,
        dockerId: row.dockerId,
        reason: "cascade",
      });
      outcome.match(
        (o) =>
          match(o)
            .with({ kind: "reaped" }, { kind: "gone" }, { kind: "stale" }, () => undefined)
            .with({ kind: "in_use" }, () =>
              log.warn({ taskId, dockerId: row.dockerId }, "cascade: network still in use"),
            )
            .exhaustive(),
        (e) => logReapError(e, row.dockerId, "cascade: network reap failed"),
      );
    }
    const volumes = await storeCall(deps.runInTx, (tx) =>
      this.#store.listVolumesForTask(tx, taskId),
    );
    if (volumes.isErr()) {
      logReapError(volumes.error, taskId, "cascade: volume rows unread");
      unread.push("volume");
    }
    for (const row of volumes.unwrapOr([])) {
      if (!isCreatedObject(row)) continue;
      const locked = await this.#volumeNameLock.withName(row.dockerId, { waitMs: null }, (held) =>
        reapVolume(deps, { id: row.id, dockerId: row.dockerId, reason: "cascade", held }),
      );
      // With no wait bound the lock is always granted.
      if (locked.isErr()) throw new Error(`cascade: volume name lock refused ${row.dockerId}`);
      locked.value.match(
        (o) =>
          match(o)
            .with({ kind: "reaped" }, { kind: "superseded" }, { kind: "stale" }, () => undefined)
            .with({ kind: "in_use" }, () =>
              log.warn({ taskId, dockerId: row.dockerId }, "cascade: volume still in use"),
            )
            .exhaustive(),
        (e) => logReapError(e, row.dockerId, "cascade: volume reap failed"),
      );
    }
    return unread;
  }

  /** Reconcile's networks: each labelled with a target instance is removed and its row reaped. */
  async #reconcileNetworks(reapTargets: ReadonlySet<string>): Promise<number> {
    const listed = await boundedDaemonCall((abortSignal) =>
      this.#docker.listNetworks({ filters: MANAGED_FILTER, abortSignal }),
    );
    if (listed.isErr()) {
      log.warn({ err: listed.error.error }, "reconcile: docker.listNetworks failed");
      return 0;
    }
    let removed = 0;
    for (const network of listed.value) {
      const stamped = network.Labels?.[LABEL_INSTANCE];
      if (stamped === undefined || !reapTargets.has(stamped)) continue;
      const read = await storeCall(this.#runInTx, (tx) =>
        this.#store.getNetworkByDockerId(tx, network.Id),
      );
      if (read.isErr()) {
        logReapError(read.error, network.Id, "reconcile: network row unread");
        continue;
      }
      const outcome = await reapDiscoveredNetwork(this.#reapDeps(), {
        dockerId: network.Id,
        row: read.value,
        reason: "crash_reconcile",
      });
      removed += outcome.match(
        (o) => countRemoved(o, network.Id, RECONCILE_IN_USE),
        (e) => {
          logReapError(e, network.Id, "reconcile: network reap failed");
          return 0;
        },
      );
    }
    return removed;
  }

  /**
   * Reconcile's volumes: each labelled with a target instance, revalidated
   * under its name's lock by its re-inspected labels, is removed and its
   * `created` row reaped. A name busy for 5 seconds is left to the orphan
   * pass.
   */
  async #reconcileVolumes(reapTargets: ReadonlySet<string>): Promise<number> {
    const listed = await boundedDaemonCall((abortSignal) =>
      this.#docker.listVolumes({ filters: MANAGED_FILTER, abortSignal }),
    );
    if (listed.isErr()) {
      log.warn({ err: listed.error.error }, "reconcile: docker.listVolumes failed");
      return 0;
    }
    const targeted = (labels: Record<string, string> | null): boolean => {
      const stamped = labels?.[LABEL_INSTANCE];
      return stamped !== undefined && reapTargets.has(stamped);
    };
    let removed = 0;
    for (const volume of listed.value.Volumes ?? []) {
      if (!targeted(volume.Labels)) continue;
      const locked = await this.#volumeNameLock.withName(
        volume.Name,
        { waitMs: REAPER_LOCK_WAIT_MS },
        (held) =>
          reapListedVolume(this.#reapDeps(), {
            name: volume.Name,
            listedInstance: volume.Labels?.[LABEL_INSTANCE],
            reason: "crash_reconcile",
            held,
            qualifies: (inspected) => targeted(inspected.Labels),
          }),
      );
      if (locked.isErr()) {
        log.info(
          { name: volume.Name },
          "reconcile: volume name busy, leaving it to the orphan pass",
        );
        continue;
      }
      removed += locked.value.match(
        (o) =>
          match(o)
            .with({ kind: "left" }, () => 0)
            .with({ kind: "removed" }, { kind: "gone" }, { kind: "in_use" }, (d) =>
              countRemoved(d, volume.Name, RECONCILE_IN_USE),
            )
            .exhaustive(),
        (e) => {
          logReapError(e, volume.Name, "reconcile: volume reap failed");
          return 0;
        },
      );
    }
    return removed;
  }

  /** What a reap runs over, each of its effects behind `fence` when the caller has one. */
  #reapDeps(fence?: TeardownFence): ReapContainerDeps {
    return {
      docker: fence === undefined ? this.#docker : fencedDocker(this.#docker, fence),
      store: this.#store,
      runInTx: fence?.runInTx ?? this.#runInTx,
    };
  }

  #wrapSession(state: SandboxSessionState, groupsDir: string): SandboxSession {
    const container = { docker: this.#docker, dockerId: state.dockerId, groupsDir };
    return {
      state,
      exec: (cmd, opts) => execBuffered(container, cmd, opts),
      execStreaming: (cmd, opts) => execStreaming(container, cmd, opts),
    };
  }
}

/** The container an exec runs in, and where its wrapper records its process group. */
interface ExecTarget {
  docker: DockerFacade;
  dockerId: string;
  groupsDir: string;
}

/**
 * Run a command and buffer the output. Caps stdout / stderr at
 * `EXEC_BUFFER_LIMIT_BYTES` per stream; consumers expecting more use
 * `execStreaming` instead.
 */
async function execBuffered(
  target: ExecTarget,
  cmd: readonly string[],
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const start = Date.now();
  const handle = await execStreaming(target, cmd, opts);
  const stdoutBuf = new BoundedBuffer(EXEC_BUFFER_LIMIT_BYTES);
  const stderrBuf = new BoundedBuffer(EXEC_BUFFER_LIMIT_BYTES);
  handle.stdout.on("data", (chunk: Buffer) => stdoutBuf.push(chunk));
  handle.stderr.on("data", (chunk: Buffer) => stderrBuf.push(chunk));
  const { exitCode } = await handle.wait();
  const truncated = stdoutBuf.truncated || stderrBuf.truncated;
  return {
    stdout: stdoutBuf.toString(),
    stderr: stderrBuf.toString(),
    exitCode,
    wallTimeSeconds: (Date.now() - start) / 1000,
    truncated,
  };
}

/**
 * Byte-cap buffer for buffered exec output. The cap is applied at the
 * byte level, so a chunk that ends mid-character is truncated at the
 * byte boundary — `toString("utf8")` then renders the trailing partial
 * sequence as a U+FFFD replacement character. The output is already
 * marked `truncated` by that point and the user-visible signal is the
 * marker, not the exact tail bytes; cleaning the boundary would mean
 * walking back the cut to the previous valid UTF-8 lead byte. Not
 * worth the complexity for a debug-shape buffer.
 */
class BoundedBuffer {
  #chunks: Buffer[] = [];
  #size = 0;
  #limit: number;
  truncated = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  push(chunk: Buffer): void {
    if (this.#size >= this.#limit) {
      this.truncated = true;
      return;
    }
    const remaining = this.#limit - this.#size;
    if (chunk.length <= remaining) {
      this.#chunks.push(chunk);
      this.#size += chunk.length;
      return;
    }
    this.#chunks.push(chunk.subarray(0, remaining));
    this.#size = this.#limit;
    this.truncated = true;
  }

  toString(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}

function execStreaming(
  target: ExecTarget,
  cmd: readonly string[],
  opts: ExecOptions = {},
): Promise<ExecStreamingHandle> {
  return runExec(new DockerExecBackend(target, cmd, opts), opts);
}

/**
 * Runs the command under `sh`, which first records its own PID in the file
 * named by `$0`. A `docker exec` process leads its own session and process
 * group, so that PID is the group the command and its children run in. `sh`
 * removes the file once the command exits, and exits with its status. A file
 * it cannot create costs the kill, not the command's output: `2>` comes first,
 * so the redirect's own error goes to /dev/null.
 */
const RECORD_GROUP = 'echo $$ 2>/dev/null > "$0"; "$@"; s=$?; rm -f "$0"; exit $s';

/**
 * Stops the group recorded in the file named by `$1`: waits up to 1 s for a
 * command that has not recorded it yet, sends TERM, and once the group's
 * leader has gone (2 s at most) sends KILL to whatever of the group is left.
 * `kill -s SIG -- -PGID` is the one form busybox, dash and bash all parse;
 * dash rejects `kill -SIG -- -PGID`.
 */
const KILL_GROUP = [
  'p=$1; n=0; while [ ! -s "$p" ] && [ "$n" -lt 10 ]; do sleep 0.1; n=$((n + 1)); done',
  'g=$(cat "$p" 2>/dev/null) || exit 0; [ -n "$g" ] || exit 0',
  'kill -s TERM -- "-$g" 2>/dev/null || kill -s TERM "$g" 2>/dev/null',
  'n=0; while kill -0 "$g" 2>/dev/null && [ "$n" -lt 20 ]; do sleep 0.1; n=$((n + 1)); done',
  'kill -s KILL -- "-$g" 2>/dev/null || kill -s KILL "$g" 2>/dev/null',
  'rm -f "$p"; exit 0',
].join("\n");

/**
 * One `docker exec` over the hijacked attach socket. The Engine API has no
 * exec kill, and closing the socket ends only the attachment (the daemon
 * runs the exec detached from the client's request), so the command runs
 * under `RECORD_GROUP` and a teardown stops it with `KILL_GROUP` in a
 * second exec, then closes the socket.
 */
class DockerExecBackend implements ExecBackend {
  readonly logFields: Record<string, unknown>;
  #docker: DockerFacade;
  #dockerId: string;
  #cmd: readonly string[];
  #opts: ExecOptions;
  #groupFile: string;
  #exec: DockerExec | undefined;
  #stream: Duplex | undefined;
  /** Whether the daemon has reaped the command, so nothing is left to stop. */
  #reaped = false;

  constructor(target: ExecTarget, cmd: readonly string[], opts: ExecOptions) {
    const { docker, dockerId, groupsDir } = target;
    this.#docker = docker;
    this.#dockerId = dockerId;
    this.#groupFile = `${groupsDir}/cogmo-exec-${randomUUID()}.pid`;
    this.#cmd = cmd;
    this.#opts = opts;
    this.logFields = { dockerId, cmd: cmd[0] };
  }

  async start(sink: ExecSink, signal: AbortSignal): Promise<ExecStarted> {
    const attachStdin = this.#opts.attachStdin === true;
    const env = this.#opts.env
      ? Object.entries(this.#opts.env).map(([k, v]) => `${k}=${v}`)
      : undefined;
    const exec = await this.#docker.getContainer(this.#dockerId).exec({
      Cmd: ["sh", "-c", RECORD_GROUP, this.#groupFile, ...this.#cmd],
      AttachStdout: true,
      AttachStderr: true,
      AttachStdin: attachStdin,
      Tty: false,
      WorkingDir: this.#opts.workingDir,
      User: this.#opts.user,
      Env: env,
    });
    signal.throwIfAborted();
    const stream = await exec.start({ hijack: true, stdin: attachStdin });
    this.#exec = exec;
    this.#stream = stream;
    stream.on("end", () => sink.ended());
    stream.on("error", (e: Error) => sink.failed(e));
    this.#docker.modem.demuxStream(
      stream,
      sinkWritable(sink, "stdout"),
      sinkWritable(sink, "stderr"),
    );
    return attachStdin ? { stdin: stream } : {};
  }

  /**
   * The attach stream can end before the daemon has reaped the process: the
   * inspect then reports `Running: true` and a null `ExitCode`, which is no
   * exit status at all. Re-inspect with a backoff until there is one, for
   * `EXIT_POLL_BUDGET_MS` at most; a deadline that settles the run first
   * stops it sooner.
   */
  async fetchExit(signal: AbortSignal): Promise<Result<number, string>> {
    const exec = this.#exec;
    if (!exec) throw new Error("docker exec output ended before it started");
    let waited = 0;
    let delay = EXIT_POLL_FIRST_DELAY_MS;
    for (;;) {
      const info = await exec.inspect();
      if (!info.Running && info.ExitCode !== null) {
        this.#reaped = true;
        return ok(info.ExitCode);
      }
      if (waited >= EXIT_POLL_BUDGET_MS) {
        return err(
          `docker exec in ${this.#dockerId} ended its output but reported no exit code after ${waited}ms (Running: ${info.Running})`,
        );
      }
      await abortableDelay(delay, signal);
      waited += delay;
      delay = Math.min(delay * 2, EXIT_POLL_MAX_DELAY_MS);
    }
  }

  /** Stop the command's process group unless it has been reaped, then close the socket. */
  async teardown(signal: AbortSignal): Promise<void> {
    try {
      if (this.#exec && !this.#reaped) await this.#killGroup(signal);
    } finally {
      this.#stream?.destroy();
    }
  }

  async #killGroup(signal: AbortSignal): Promise<void> {
    const killer = await this.#docker.getContainer(this.#dockerId).exec({
      Cmd: ["sh", "-c", KILL_GROUP, "cogmo-exec-kill", this.#groupFile],
      AttachStdout: true,
      AttachStderr: true,
      User: this.#opts.user,
    });
    const stream = await killer.start({ hijack: true, stdin: false });
    stream.resume();
    try {
      await finished(stream, { writable: false, signal });
    } finally {
      stream.destroy();
    }
  }
}

/** Resolves after `ms`, or rejects with `signal`'s reason once it aborts first. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A Writable `demuxStream` can write one stream's chunks into. */
function sinkWritable(sink: ExecSink, stream: ExecStreamName): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback): void {
      sink.output(stream, chunk);
      callback();
    },
  });
}

/** What reconcile logs for an object the daemon refuses to remove as in use. */
const RECONCILE_IN_USE = "reconcile: object in use, leaving it to the orphan pass";

/** The proxy registration a `create` got: the socket path it mounts, and so releases. */
interface ProxyRegistration {
  proxy: CogmoSocketProxy;
  socketPath: string;
}

/**
 * Release the proxy registration a failed `create` got, if it got one and
 * it still serves the task; a failure here is logged, not raised over the
 * original error.
 */
async function releaseProxyScope(
  registration: ProxyRegistration | null,
  taskId: string,
): Promise<void> {
  if (!registration) return;
  await registration.proxy.releaseTask(taskId, registration.socketPath).catch((err: unknown) => {
    log.warn({ err, taskId }, "proxy release failed during create rollback");
  });
}
