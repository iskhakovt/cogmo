import type { Result, ResultAsync } from "neverthrow";
import type { ResourceLimits } from "../types.js";
import type { HeldName, VolumeNameLock } from "../volume-name-lock.js";
import type { ProxyRejection } from "./rejection.js";

/**
 * Shared types for the Docker socket proxy. A task's scope is carried by
 * its socket's state while the socket serves (`task-sockets.ts`), and each
 * request reads it from the socket that accepted the connection. The scope
 * drives label injection, the resource caps on `POST /containers/create`
 * and the lineage of the child rows it inserts.
 */
export interface TaskScope {
  /** Cogmo `coding_tasks.id` — denormalized into `cogmo.root_task` label. */
  taskId: string;
  /**
   * The supervisor-created depth-0 container the task's ownership is
   * anchored to; `null` until its row exists, when every check that needs
   * ownership, a create included, is `unavailable`.
   */
  anchor: TaskAnchor | null;
  /** Depth of the parent container (0 for the task container itself). */
  parentDepth: number;
  /** OCI runtime injected onto every `POST /containers/create`. */
  runtime: "sysbox-runc" | "runc";
  /** systemd slice or cgroupfs path written to `HostConfig.CgroupParent`. */
  cgroupParent: string;
  /** Cogmo instance id — written into `cogmo.instance`. */
  instanceId: string;
  /** The task's limits: injected into a child create that sets none, and its cap. */
  resourceLimits: ResourceLimits;
  /** The task's TTL, which a child's row carries. */
  ttlExpiresAt: Date;
}

/** The task's depth-0 container: its row and its docker id, known together. */
export interface TaskAnchor {
  /** The `containers` row id, which a child's row names as its parent. */
  readonly rowId: string;
  /** The daemon's id, written into a child's `cogmo.parent` label. */
  readonly dockerId: string;
}

export interface ProxyOptions {
  /** Path to host Docker socket. Defaults to `/var/run/docker.sock`. */
  hostDockerSocket?: string;
  /** Directory holding per-task sockets. Created at `create()` if missing. */
  socketDir: string;
  /** The store's `containers` rows, which decide what a task owns. */
  containerRows: ContainerRows;
  /** The writes that follow a child's create, start and removal. */
  childContainers: ChildContainers;
  /** The store's `networks` rows, which decide what networks a task owns, and their writes. */
  taskNetworks: TaskNetworks;
  /** The store's `volumes` rows, which decide what volumes a task owns, and their writes. */
  taskVolumes: TaskVolumes;
  /** The process's volume name lock, which the reaper holds too. */
  volumeNameLock: VolumeNameLock;
  /**
   * The skills deps cache's volume name (`COGMO_SKILLS_DEPS_VOLUME`), which a
   * task may not create, whatever its prefix.
   */
  skillsDepsVolume: string;
}

/** A `containers` row that carries a task's `root_task_id` and is not `reaped`. */
export interface TaskContainerRow {
  /** The row's id, which a child's `parentId` names. */
  readonly id: string;
  readonly dockerId: string;
  /** `null` for a depth-0 row. */
  readonly parentId: string | null;
  /** 0 for a depth-0 container, 1 for a child. */
  readonly depth: number;
  readonly status: "starting" | "running" | "exited";
}

/** The store read failed; the proxy answers `unavailable`. */
export interface StoreFailed {
  kind: "store_failed";
  cause: unknown;
}

/**
 * Read access to the `containers` rows, read on every request that checks
 * ownership. A task owns only its scope's depth-0 row and that row's
 * children among them (`ownership.ts`).
 */
export interface ContainerRows {
  forTask(taskId: string): ResultAsync<ReadonlyArray<TaskContainerRow>, StoreFailed>;
}

/**
 * A child's `containers` row, inserted in `starting` once the daemon has
 * answered 201 to its create (design/sandbox.md → Child containers).
 */
export interface ChildRecord {
  dockerId: string;
  /** The task's depth-0 row. */
  parentId: string;
  rootTaskId: string;
  depth: number;
  /** The image as the task named it. */
  image: string;
  runtime: "sysbox-runc" | "runc";
  /** The Cogmo labels the create policy injected. */
  labels: Readonly<Record<string, string>>;
  /** The limits the create policy injected or capped. */
  resourceLimits: ResourceLimits;
  ttlExpiresAt: Date;
  instanceId: string;
}

/**
 * A created object's row, a child's or a network's, was not written: the
 * insert failed, or the create was cut off first, by its deadline or its
 * socket's teardown. Either way the object's removal is under way in the
 * background, and what the daemon refuses is left to the orphan pass; the
 * use case has logged why.
 */
export type RecordFailed = { kind: "record_failed" } | { kind: "cut_off" };

/**
 * Whether a child's start stands. `started` covers a row moved to
 * `running`, one already `running` (a child stopped and started again), and
 * one already `exited` because the child is gone (a `--rm` child that ran,
 * exited and removed itself before the row write). `reaped` is a row a reap
 * finished meanwhile, whose container has been killed and removed.
 */
export type ChildStartOutcome = { kind: "started" } | { kind: "reaped" };

/**
 * Why a child's container is gone with no reap: the daemon removed it at
 * the task's request, no longer has it, or the proxy removed it for a
 * create cut off before its row insert committed.
 */
export type ChildExitCause = "removed_by_task" | "missing_from_daemon" | "cut_off_create";

/** Why a child's container is gone once the daemon has answered the task's `DELETE` of it. */
export type ChildRemovalCause = Extract<ChildExitCause, "removed_by_task" | "missing_from_daemon">;

/**
 * The store writes that follow the daemon's answers to a task's child
 * requests (design/sandbox.md → Container state machine). Built at boot over
 * the sandbox store and the daemon; the proxy never reaches either itself.
 */
export interface ChildContainers {
  /**
   * Insert the child's row unless `cutOff` aborts first: the create's
   * deadline, or its socket's teardown. A failed insert, or one cut off,
   * answers at once and removes the container in the background, with its
   * anonymous volumes.
   */
  record(child: ChildRecord, cutOff: AbortSignal): ResultAsync<void, RecordFailed>;
  /** `starting → running` once the daemon has started or restarted the child. */
  started(child: TaskContainerRow): ResultAsync<ChildStartOutcome, StoreFailed>;
  /**
   * `→ exited` once a task's `DELETE` of the child is answered: removed at
   * its request, or already gone from the daemon.
   */
  removed(child: TaskContainerRow, cause: ChildRemovalCause): ResultAsync<void, StoreFailed>;
  /**
   * The live children the daemon still has. One it no longer has (a
   * `docker run --rm` child removes itself, with no `DELETE` through the
   * proxy) moves to `exited`, as the reaper's stale pass would move it. One
   * whose inspect fails, times out, or is cut off by `signal`, the task
   * socket's, counts as live.
   */
  reconcile(
    children: ReadonlyArray<TaskContainerRow>,
    signal: AbortSignal,
  ): ResultAsync<ReadonlyArray<TaskContainerRow>, StoreFailed>;
}

/**
 * A `networks` row the task owns: its `root_task_id` is the task's, its
 * `instance_id` this process's, and it is `created` (design/sandbox.md →
 * Proxy Design → Ownership).
 */
export interface TaskNetworkRow {
  readonly id: string;
  /** The network's full id, which is never reused. */
  readonly dockerId: string;
}

/**
 * A task network's row, inserted in `created` once the daemon has answered
 * 201 to its create (design/sandbox.md → Network and volume state machine).
 */
export interface NetworkRecord {
  dockerId: string;
  /** The task's depth-0 row. */
  parentId: string;
  rootTaskId: string;
  depth: number;
  /** The Cogmo labels the network policy injected. */
  labels: Readonly<Record<string, string>>;
  ttlExpiresAt: Date;
  instanceId: string;
}

/** Why a task network's row moves to `reaped` through the proxy. */
export type NetworkRemovalCause = "removed_by_task" | "gone";

/**
 * The `networks` rows a task's requests read and write, over the sandbox
 * store and the daemon; the proxy never reaches either itself.
 */
export interface TaskNetworks {
  /** The task's `created` rows of this instance. */
  forTask(
    taskId: string,
    instanceId: string,
  ): ResultAsync<ReadonlyArray<TaskNetworkRow>, StoreFailed>;
  /**
   * Insert the network's row unless `cutOff` aborts first. A failed insert,
   * or one cut off, answers at once and removes the network in the
   * background.
   */
  record(network: NetworkRecord, cutOff: AbortSignal): ResultAsync<void, RecordFailed>;
  /** `created → reaped`; a row another path reaped first is left as it is. */
  reaped(network: TaskNetworkRow, cause: NetworkRemovalCause): ResultAsync<void, StoreFailed>;
  /**
   * The rows whose network the daemon still has, from one listing by the
   * rows' ids, bounded by 5 seconds and by `signal`, the task socket's. A
   * row counts only when a listed network has its exact id, since the
   * daemon's `id` filter matches prefixes; one with none moves to `gone`. A
   * listing that fails, times out, is cut off or is not a list of networks
   * with full ids counts every row.
   */
  reconcile(
    networks: ReadonlyArray<TaskNetworkRow>,
    signal: AbortSignal,
  ): ResultAsync<ReadonlyArray<TaskNetworkRow>, StoreFailed>;
}

/**
 * A `volumes` row of the task and this instance that is `created`. The
 * task owns its volume only while the volume's labels name the row's task
 * and instance too, since a volume name can be reused (design/sandbox.md →
 * Proxy Design → Ownership).
 */
export interface TaskVolumeRow {
  readonly id: string;
  /** The volume's name. */
  readonly dockerId: string;
  readonly rootTaskId: string;
  readonly instanceId: string;
}

/**
 * A task volume's row, inserted in `created` once the daemon has answered
 * 201 to its create with this task's and this instance's labels.
 */
export interface VolumeRecord {
  /** The volume's name, as the 201 names it. */
  dockerId: string;
  /** The task's depth-0 row. */
  parentId: string;
  rootTaskId: string;
  depth: number;
  /** The Cogmo labels the volume policy injected. */
  labels: Readonly<Record<string, string>>;
  ttlExpiresAt: Date;
  instanceId: string;
}

/** Why a task volume's row moves to `reaped` through the proxy. */
export type VolumeRemovalCause = "removed_by_task" | "gone";

/**
 * Why a volume's 201 got no row of the task: it names a volume without the
 * task's `cogmo.root_task` (`foreign`), or one labelled with the task and
 * another instance (`other_instance`), both with no write; or the insert
 * failed. Nothing is removed in any case: the 201 may name a volume the
 * task already had.
 */
export type VolumeRecordFailed =
  | { kind: "foreign" }
  | { kind: "other_instance" }
  | { kind: "record_failed" };

/**
 * The `volumes` rows a task's requests read and write, over the sandbox
 * store; the proxy never reaches it itself.
 */
export interface TaskVolumes {
  /** The task's `created` rows of this instance. */
  forTask(
    taskId: string,
    instanceId: string,
  ): ResultAsync<ReadonlyArray<TaskVolumeRow>, StoreFailed>;
  /**
   * Record the volume a 201 named, whose labels are `answered`: inserted,
   * the task's own live row found, or another task's or instance's row of
   * the name superseded. Resolves to the name's row. A throw is a bug.
   */
  record(
    volume: VolumeRecord,
    answered: Readonly<Record<string, string>>,
  ): ResultAsync<TaskVolumeRow, VolumeRecordFailed>;
  /**
   * Discard an unnamed create's volume, whose name its client never
   * learned, under the name's lock (`held`), once its insert has settled:
   * removed, and the task's row of the name moved to `reaped` as `gone`,
   * only while the volume's labels name the task and instance. Whatever it
   * leaves (labels of another, a refusal, a failed call) is logged, for the
   * orphan pass or, with a row, the TTL pass or the cascade.
   */
  discard(held: HeldName, volume: VolumeRecord): Promise<void>;
  /** `created → reaped`; a row another path reaped first is left as it is. */
  reaped(volume: TaskVolumeRow, cause: VolumeRemovalCause): ResultAsync<void, StoreFailed>;
}

/** What the create policy reads from an image inspect. */
export interface ImageFacts {
  /** The image's content-addressed id, forwarded in place of the name asked for. */
  id: string;
  /** `Config.Env`: image `ENV` merges into the container's OCI env. */
  env: ReadonlyArray<string>;
}

/** The daemon's own platform, from `GET /version`. */
export interface HostPlatform {
  readonly os: string;
  readonly arch: string;
}

/**
 * How a daemon lookup fails: `not_found` for an image the daemon does not
 * have, `malformed` for a reference the daemon refuses to parse,
 * `unavailable` for a lookup that failed.
 */
export type LookupFailure = Extract<
  ProxyRejection,
  { kind: "not_found" | "malformed" | "unavailable" }
>;

/** The daemon reads the create policy needs. A failure is a value. */
export interface DaemonLookups {
  inspectImage(ref: string): Promise<Result<ImageFacts, LookupFailure>>;
  hostPlatform(): Promise<Result<HostPlatform, LookupFailure>>;
  /**
   * The address a published port binds to: the `bridge` network's IPv4
   * gateway on a rootful daemon, loopback on a rootless one.
   */
  publishAddress(): Promise<Result<string, LookupFailure>>;
}

/**
 * How a ref lookup fails: `not_found` for a ref the daemon cannot resolve,
 * with the inspect's status, 404 for no such object or 400 for one the
 * daemon refused to resolve (an ambiguous id prefix); `unavailable`
 * otherwise.
 */
export type ResolveFailure =
  | (Extract<ProxyRejection, { kind: "not_found" }> & { daemonStatus: 404 | 400 })
  | Extract<ProxyRejection, { kind: "unavailable" }>;

/** The daemon lookups that resolve a ref in a path or body to the object's full id. */
export interface RefLookups {
  /** `GET /containers/{ref}/json`: a full id, a unique id prefix or a name. */
  resolveContainer(ref: string): Promise<Result<string, ResolveFailure>>;
  /** `GET /networks/{ref}`: a full id, a name or a unique id prefix. */
  resolveNetwork(ref: string): Promise<Result<string, ResolveFailure>>;
  /**
   * `GET /volumes/{name}` under the request's version prefix, bounded by 5
   * seconds and cut off by `signal`; `unavailable` when it failed.
   */
  inspectVolume(
    name: string,
    versionPrefix: string,
    signal: AbortSignal,
  ): Promise<Result<VolumeInspected, Extract<ProxyRejection, { kind: "unavailable" }>>>;
}

/**
 * A volume inspect's answer: the volume, with its labels; none by that
 * name; or a volume under another name, which nothing owns.
 */
export type VolumeInspected =
  | {
      kind: "present";
      labels: Readonly<Record<string, string>>;
      /** The daemon's answer, which an owned inspect is answered with. */
      inspect: Readonly<Record<string, unknown>>;
    }
  | { kind: "missing" }
  | { kind: "misnamed" };
