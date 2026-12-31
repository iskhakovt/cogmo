import { and, asc, desc, eq, getTableColumns, inArray, isNull, ne, sql } from "drizzle-orm";
import { match } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type { ContainerLabels, ResourceLimits } from "../types.js";
import {
  CREATED_VOLUME,
  cogmoInstances,
  type containerReapedReason,
  containers,
  type sandboxObjectKind,
  type sandboxObjectReapedReason,
  sandboxObjects,
} from "./schema.js";

export type ContainerRuntime = "sysbox-runc" | "runc";
export type ContainerStatus = "starting" | "running" | "exited" | "reaped";

/** What a `reaped` row records as its reason: the `container_reaped_reason` pgEnum. */
export type ContainerReapedReason = (typeof containerReapedReason.enumValues)[number];

/** Why a container is being reaped — what a reap transition carries. */
export type ContainerReapReason = Exclude<ContainerReapedReason, "unknown">;

/**
 * The legal `containers.status` transitions (design/sandbox.md → Container
 * state machine). `at` stamps `started_at` on the way into `running` and
 * `exited_at` on the way into a terminal state; a row that is already
 * `exited` keeps its `exited_at` when it is reaped.
 *
 * A reap names no `from`: it is legal from every state but `reaped`, and it
 * must land on a row another path moved forward (`starting → running`)
 * between the reaper's read and its kill — the container is gone either way.
 */
export type ContainerTransition =
  | { from: "starting"; to: "running" }
  | { from: "starting" | "running"; to: "exited" }
  | { to: "reaped"; reason: ContainerReapReason };

export type ContainerTransitionResult =
  | { kind: "transitioned" }
  /** The row is not in `from` (for a reap: is already `reaped`); `status` is what it holds. */
  | { kind: "stale"; status: ContainerStatus };
export type SandboxObjectStatus = "created" | "reaped";
type SandboxObjectKind = (typeof sandboxObjectKind.enumValues)[number];

/** What a `reaped` network or volume row records as its reason: the `sandbox_object_reaped_reason` pgEnum. */
export type SandboxObjectReapedReason = (typeof sandboxObjectReapedReason.enumValues)[number];

/** A network id is never reused, so no network is `superseded`. */
export type NetworkReapedReason = Exclude<SandboxObjectReapedReason, "superseded">;

/** Why a reaper pass or the cascade reaps a network or volume. */
export type PassReapedReason = Extract<
  SandboxObjectReapedReason,
  "ttl_expired" | "cascade" | "dead_instance" | "crash_reconcile"
>;

/**
 * A `created → reaped` transition of a network or volume row
 * (design/sandbox.md → Network and volume state machine). `stale` means the
 * row is no longer `created`; `status` is what it holds.
 */
export type SandboxObjectTransitionResult =
  { kind: "transitioned" } | { kind: "stale"; status: "reaped" };

export interface CogmoInstance {
  id: string;
  /** The `serve_instances` row of the process this instance belongs to. */
  serveInstanceId: string;
  host: string;
  pid: number;
  stoppedAt: Date | null;
  createdAt: Date;
}

export interface ContainerRow {
  id: string;
  dockerId: string;
  parentId: string | null;
  rootTaskId: string;
  depth: number;
  image: string;
  runtime: ContainerRuntime;
  labels: ContainerLabels;
  resourceLimits: ResourceLimits;
  status: ContainerStatus;
  /** Set exactly when `status` is `reaped` (`chk_containers_reaped_reason`). */
  reapedReason: ContainerReapedReason | null;
  ttlExpiresAt: Date;
  startedAt: Date | null;
  exitedAt: Date | null;
  instanceId: string;
  createdAt: Date;
}

/** A row whose container the DB still expects to find on the daemon. */
export type LiveContainerRow = ContainerRow & { status: "starting" | "running" };

export function isLiveContainer(row: ContainerRow): row is LiveContainerRow {
  return row.status === "starting" || row.status === "running";
}

/** A task's Docker network or volume; which of the two, the operation that reads it says. */
export interface SandboxObjectRow {
  id: string;
  /** A network's Docker id, or a volume's name. */
  dockerId: string;
  parentId: string | null;
  rootTaskId: string;
  depth: number;
  labels: ContainerLabels;
  status: SandboxObjectStatus;
  /** Set exactly when `status` is `reaped` (`chk_sandbox_objects_reaped_reason`). */
  reapedReason: SandboxObjectReapedReason | null;
  ttlExpiresAt: Date;
  instanceId: string;
  createdAt: Date;
}

export type NetworkRow = SandboxObjectRow;
export type VolumeRow = SandboxObjectRow;

/** A network or volume row whose object the DB still expects to find on the daemon. */
export function isCreatedObject(
  row: SandboxObjectRow,
): row is SandboxObjectRow & { status: "created" } {
  return row.status === "created";
}

export interface SandboxObjectInsert {
  dockerId: string;
  parentId: string | null;
  rootTaskId: string;
  depth: number;
  labels: ContainerLabels;
  ttlExpiresAt: Date;
  instanceId: string;
}

export interface SandboxStore {
  // --- Instances ---

  /** Insert the row of a sandbox client the process `serveInstanceId` builds. */
  insertInstance(
    tx: Transaction,
    params: { host: string; pid: number; serveInstanceId: string },
  ): Promise<CogmoInstance>;

  /** Mark an instance as stopped, if it is still open. Called on graceful shutdown. */
  closeInstance(tx: Transaction, id: string): Promise<void>;

  /**
   * Mark every listed instance that is still open as stopped. Called by
   * boot-time reconcile on the prior instances whose containers it reaped;
   * a `stopped_at` another path already set is kept.
   */
  closeInstances(tx: Transaction, ids: readonly string[]): Promise<void>;

  /** Load an instance row by id. */
  getInstance(tx: Transaction, id: string): Promise<CogmoInstance | undefined>;

  /** List instances that are still considered live (stopped_at IS NULL). */
  listLiveInstances(tx: Transaction): Promise<readonly CogmoInstance[]>;

  // --- Containers ---

  /**
   * Insert a new container row. The supervisor calls this after Docker has
   * returned the container id so the row holds the real `docker_id` from the
   * start (no placeholder pattern in slice 1).
   */
  insertContainer(
    tx: Transaction,
    params: {
      dockerId: string;
      parentId: string | null;
      rootTaskId: string;
      depth: number;
      image: string;
      runtime: ContainerRuntime;
      labels: ContainerLabels;
      resourceLimits: ResourceLimits;
      ttlExpiresAt: Date;
      instanceId: string;
    },
  ): Promise<ContainerRow>;

  /**
   * Move a container to `to` in one conditional UPDATE, guarded on `from`
   * (or on `status <> 'reaped'` for a reap, which also writes its `reason`
   * to `reaped_reason`). `stale` means another path (the reaper, a cascade,
   * the supervisor) finished the row first; the caller decides whether that
   * matters. A missing row is an invariant violation and throws — callers
   * hold a row they just read, and rows are never deleted.
   */
  transitionContainerStatus(
    tx: Transaction,
    params: { id: string; at: Date } & ContainerTransition,
  ): Promise<ContainerTransitionResult>;

  /** Load a container row by Cogmo id. */
  getContainer(tx: Transaction, id: string): Promise<ContainerRow | undefined>;

  /** Load a container row by Docker id. */
  getContainerByDockerId(tx: Transaction, dockerId: string): Promise<ContainerRow | undefined>;

  /**
   * List every container belonging to an instance, regardless of status.
   * Used by the boot-time crash-recovery pass to reconcile DB rows with
   * the daemon's view.
   */
  listContainersForInstance(tx: Transaction, instanceId: string): Promise<readonly ContainerRow[]>;

  /** List containers in a root-task scope, ordered by depth DESC so cascade teardown reaps children before parents. */
  listContainersForTask(tx: Transaction, rootTaskId: string): Promise<readonly ContainerRow[]>;

  // --- Networks ---

  /** Insert a network row, status starts at 'created'. Called by the proxy on `POST /networks/create`. */
  insertNetwork(tx: Transaction, params: SandboxObjectInsert): Promise<NetworkRow>;

  /**
   * Move a network row `created → reaped` in one conditional UPDATE, writing
   * `reason` to `reaped_reason`. `stale` means another path reaped it first.
   * A missing row is an invariant violation and throws: callers hold a row
   * they read, and rows are never deleted.
   */
  transitionNetworkStatus(
    tx: Transaction,
    params: { id: string; reason: NetworkReapedReason },
  ): Promise<SandboxObjectTransitionResult>;

  /** Load a network by Cogmo id. */
  getNetwork(tx: Transaction, id: string): Promise<NetworkRow | undefined>;

  /** Load the `created` network row of a Docker network id. */
  getNetworkByDockerId(tx: Transaction, dockerId: string): Promise<NetworkRow | undefined>;

  /** List every network for an instance. Used by crash recovery. */
  listNetworksForInstance(tx: Transaction, instanceId: string): Promise<readonly NetworkRow[]>;

  /** List networks in a root-task scope, ordered by depth DESC for cascade teardown. */
  listNetworksForTask(tx: Transaction, rootTaskId: string): Promise<readonly NetworkRow[]>;

  /**
   * The `created` networks of a root task on one instance: the rows the task
   * owns there, which the proxy reads on every network request.
   */
  listCreatedNetworksForTask(
    tx: Transaction,
    params: { rootTaskId: string; instanceId: string },
  ): Promise<readonly NetworkRow[]>;

  // --- Volumes ---

  /** Insert a volume row, status starts at 'created'. */
  insertVolume(tx: Transaction, params: SandboxObjectInsert): Promise<VolumeRow>;

  /**
   * Insert a volume row in `created`, or return the name's live row when it
   * has one (`recovered`), whoever it belongs to: an `ON CONFLICT` on the
   * partial unique index over live names, with a no-op SET
   * (`.agents/rules/store-pattern.md` → Keyed inserts). Under REPEATABLE READ, a
   * conflict with a row committed after the snapshot raises `40001`, which the
   * transactor retries.
   */
  insertOrRecoverVolume(
    tx: Transaction,
    params: SandboxObjectInsert,
  ): Promise<{ kind: "new" | "recovered"; row: VolumeRow }>;

  /** As `transitionNetworkStatus`, for a volume row. */
  transitionVolumeStatus(
    tx: Transaction,
    params: { id: string; reason: SandboxObjectReapedReason },
  ): Promise<SandboxObjectTransitionResult>;

  /** Load a volume by Cogmo id. */
  getVolume(tx: Transaction, id: string): Promise<VolumeRow | undefined>;

  /**
   * Load the `created` volume row of a name (Docker's volume id). A name can
   * hold `reaped` rows besides, which are not its row.
   */
  getVolumeByDockerId(tx: Transaction, dockerId: string): Promise<VolumeRow | undefined>;

  /** List every volume for an instance. Used by crash recovery. */
  listVolumesForInstance(tx: Transaction, instanceId: string): Promise<readonly VolumeRow[]>;

  /** List volumes in a root-task scope, ordered by depth DESC for cascade teardown. */
  listVolumesForTask(tx: Transaction, rootTaskId: string): Promise<readonly VolumeRow[]>;
}

export class DrizzleSandboxStore implements SandboxStore {
  // --- Instances ---

  async insertInstance(
    tx: Transaction,
    params: { host: string; pid: number; serveInstanceId: string },
  ): Promise<CogmoInstance> {
    return single(
      await tx
        .insert(cogmoInstances)
        .values({ host: params.host, pid: params.pid, serveInstanceId: params.serveInstanceId })
        .returning({
          id: cogmoInstances.id,
          serveInstanceId: cogmoInstances.serveInstanceId,
          host: cogmoInstances.host,
          pid: cogmoInstances.pid,
          stoppedAt: cogmoInstances.stoppedAt,
          createdAt: cogmoInstances.createdAt,
        }),
    );
  }

  async closeInstance(tx: Transaction, id: string): Promise<void> {
    await this.closeInstances(tx, [id]);
  }

  async closeInstances(tx: Transaction, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await tx
      .update(cogmoInstances)
      .set({ stoppedAt: new Date() })
      .where(and(inArray(cogmoInstances.id, [...ids]), isNull(cogmoInstances.stoppedAt)));
  }

  async getInstance(tx: Transaction, id: string): Promise<CogmoInstance | undefined> {
    const rows = await tx
      .select({
        id: cogmoInstances.id,
        serveInstanceId: cogmoInstances.serveInstanceId,
        host: cogmoInstances.host,
        pid: cogmoInstances.pid,
        stoppedAt: cogmoInstances.stoppedAt,
        createdAt: cogmoInstances.createdAt,
      })
      .from(cogmoInstances)
      .where(eq(cogmoInstances.id, id))
      .limit(1);
    return rows[0];
  }

  async listLiveInstances(tx: Transaction): Promise<readonly CogmoInstance[]> {
    return tx
      .select({
        id: cogmoInstances.id,
        serveInstanceId: cogmoInstances.serveInstanceId,
        host: cogmoInstances.host,
        pid: cogmoInstances.pid,
        stoppedAt: cogmoInstances.stoppedAt,
        createdAt: cogmoInstances.createdAt,
      })
      .from(cogmoInstances)
      .where(isNull(cogmoInstances.stoppedAt))
      .orderBy(asc(cogmoInstances.createdAt));
  }

  // --- Containers ---

  async insertContainer(
    tx: Transaction,
    params: {
      dockerId: string;
      parentId: string | null;
      rootTaskId: string;
      depth: number;
      image: string;
      runtime: ContainerRuntime;
      labels: ContainerLabels;
      resourceLimits: ResourceLimits;
      ttlExpiresAt: Date;
      instanceId: string;
    },
  ): Promise<ContainerRow> {
    const row = single(
      await tx
        .insert(containers)
        .values({
          dockerId: params.dockerId,
          parentId: params.parentId,
          rootTaskId: params.rootTaskId,
          depth: params.depth,
          image: params.image,
          runtime: params.runtime,
          labels: params.labels,
          resourceLimits: params.resourceLimits,
          status: "starting",
          ttlExpiresAt: params.ttlExpiresAt,
          instanceId: params.instanceId,
        })
        .returning(),
    );
    return row;
  }

  async transitionContainerStatus(
    tx: Transaction,
    params: { id: string; at: Date } & ContainerTransition,
  ): Promise<ContainerTransitionResult> {
    // `coalesce` keeps the `exited_at` an `exited` row already carries. The
    // ISO string, not the Date, goes into the fragment: raw `sql` skips the
    // column's driver mapping, and postgres-js rejects a Date bind.
    const set = match(params)
      .with({ to: "running" }, ({ to }) => ({ status: to, startedAt: params.at }))
      .with({ to: "exited" }, ({ to }) => ({ status: to, exitedAt: params.at }))
      .with({ to: "reaped" }, ({ to, reason }) => ({
        status: to,
        reapedReason: reason,
        exitedAt: sql`coalesce(${containers.exitedAt}, ${params.at.toISOString()}::timestamptz)`,
      }))
      .exhaustive();
    const guard = match(params)
      .with({ to: "reaped" }, () => ne(containers.status, "reaped"))
      .with({ to: "running" }, ({ from }) => eq(containers.status, from))
      .with({ to: "exited" }, ({ from }) => eq(containers.status, from))
      .exhaustive();
    const updated = await tx
      .update(containers)
      .set(set)
      .where(and(eq(containers.id, params.id), guard))
      .returning({ id: containers.id });
    if (updated.length > 0) return { kind: "transitioned" };
    const current = await tx
      .select({ status: containers.status })
      .from(containers)
      .where(eq(containers.id, params.id))
      .limit(1);
    const row = current[0];
    if (row === undefined) {
      throw new Error(`transitionContainerStatus: no containers row with id ${params.id}`);
    }
    return { kind: "stale", status: row.status };
  }

  async getContainer(tx: Transaction, id: string): Promise<ContainerRow | undefined> {
    const rows = await tx.select().from(containers).where(eq(containers.id, id)).limit(1);
    return rows[0];
  }

  async getContainerByDockerId(
    tx: Transaction,
    dockerId: string,
  ): Promise<ContainerRow | undefined> {
    const rows = await tx
      .select()
      .from(containers)
      .where(eq(containers.dockerId, dockerId))
      .limit(1);
    return rows[0];
  }

  async listContainersForInstance(
    tx: Transaction,
    instanceId: string,
  ): Promise<readonly ContainerRow[]> {
    return tx
      .select()
      .from(containers)
      .where(eq(containers.instanceId, instanceId))
      .orderBy(asc(containers.createdAt));
  }

  async listContainersForTask(
    tx: Transaction,
    rootTaskId: string,
  ): Promise<readonly ContainerRow[]> {
    // depth DESC: callers iterate to tear down children before parents
    // (a parent reaped first leaves orphaned children that the daemon
    // refuses to remove because they reference the parent's namespace).
    return tx
      .select()
      .from(containers)
      .where(and(eq(containers.rootTaskId, rootTaskId)))
      .orderBy(desc(containers.depth));
  }

  // --- Networks ---

  async insertNetwork(tx: Transaction, params: SandboxObjectInsert): Promise<NetworkRow> {
    return insertObject(tx, "network", params);
  }

  async transitionNetworkStatus(
    tx: Transaction,
    params: { id: string; reason: NetworkReapedReason },
  ): Promise<SandboxObjectTransitionResult> {
    return reapObject(tx, "network", params);
  }

  async getNetwork(tx: Transaction, id: string): Promise<NetworkRow | undefined> {
    return getObject(tx, "network", id);
  }

  async getNetworkByDockerId(tx: Transaction, dockerId: string): Promise<NetworkRow | undefined> {
    return getCreatedObject(tx, "network", dockerId);
  }

  async listNetworksForInstance(
    tx: Transaction,
    instanceId: string,
  ): Promise<readonly NetworkRow[]> {
    return listObjectsForInstance(tx, "network", instanceId);
  }

  async listNetworksForTask(tx: Transaction, rootTaskId: string): Promise<readonly NetworkRow[]> {
    return listObjectsForTask(tx, "network", rootTaskId);
  }

  async listCreatedNetworksForTask(
    tx: Transaction,
    params: { rootTaskId: string; instanceId: string },
  ): Promise<readonly NetworkRow[]> {
    return tx
      .select(OBJECT_COLUMNS)
      .from(sandboxObjects)
      .where(
        and(
          eq(sandboxObjects.kind, "network"),
          eq(sandboxObjects.rootTaskId, params.rootTaskId),
          eq(sandboxObjects.instanceId, params.instanceId),
          eq(sandboxObjects.status, "created"),
        ),
      );
  }

  // --- Volumes ---

  async insertVolume(tx: Transaction, params: SandboxObjectInsert): Promise<VolumeRow> {
    return insertObject(tx, "volume", params);
  }

  async insertOrRecoverVolume(
    tx: Transaction,
    params: SandboxObjectInsert,
  ): Promise<{ kind: "new" | "recovered"; row: VolumeRow }> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(sandboxObjects)
      .values(objectValues("volume", params))
      .onConflictDoUpdate({
        target: sandboxObjects.dockerId,
        targetWhere: CREATED_VOLUME,
        set: { dockerId: params.dockerId },
      })
      .returning({ ...OBJECT_COLUMNS, inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "new" : "recovered", row };
  }

  async transitionVolumeStatus(
    tx: Transaction,
    params: { id: string; reason: SandboxObjectReapedReason },
  ): Promise<SandboxObjectTransitionResult> {
    return reapObject(tx, "volume", params);
  }

  async getVolume(tx: Transaction, id: string): Promise<VolumeRow | undefined> {
    return getObject(tx, "volume", id);
  }

  async getVolumeByDockerId(tx: Transaction, dockerId: string): Promise<VolumeRow | undefined> {
    return getCreatedObject(tx, "volume", dockerId);
  }

  async listVolumesForInstance(tx: Transaction, instanceId: string): Promise<readonly VolumeRow[]> {
    return listObjectsForInstance(tx, "volume", instanceId);
  }

  async listVolumesForTask(tx: Transaction, rootTaskId: string): Promise<readonly VolumeRow[]> {
    return listObjectsForTask(tx, "volume", rootTaskId);
  }
}

// --- The `sandbox_objects` queries both kinds share ---

const { kind: _kind, ...OBJECT_COLUMNS } = getTableColumns(sandboxObjects);

function objectValues(kind: SandboxObjectKind, params: SandboxObjectInsert) {
  return {
    kind,
    dockerId: params.dockerId,
    parentId: params.parentId,
    rootTaskId: params.rootTaskId,
    depth: params.depth,
    labels: params.labels,
    status: "created" as const,
    ttlExpiresAt: params.ttlExpiresAt,
    instanceId: params.instanceId,
  };
}

async function insertObject(
  tx: Transaction,
  kind: SandboxObjectKind,
  params: SandboxObjectInsert,
): Promise<SandboxObjectRow> {
  return single(
    await tx.insert(sandboxObjects).values(objectValues(kind, params)).returning(OBJECT_COLUMNS),
  );
}

async function reapObject(
  tx: Transaction,
  kind: SandboxObjectKind,
  { id, reason }: { id: string; reason: SandboxObjectReapedReason },
): Promise<SandboxObjectTransitionResult> {
  const object = and(eq(sandboxObjects.id, id), eq(sandboxObjects.kind, kind));
  const updated = await tx
    .update(sandboxObjects)
    .set({ status: "reaped", reapedReason: reason })
    .where(and(object, eq(sandboxObjects.status, "created")))
    .returning({ id: sandboxObjects.id });
  if (updated.length > 0) return { kind: "transitioned" };
  const current = await tx
    .select({ status: sandboxObjects.status })
    .from(sandboxObjects)
    .where(object)
    .limit(1);
  return staleOrThrow(kind, id, current[0]?.status);
}

async function getObject(
  tx: Transaction,
  kind: SandboxObjectKind,
  id: string,
): Promise<SandboxObjectRow | undefined> {
  const rows = await tx
    .select(OBJECT_COLUMNS)
    .from(sandboxObjects)
    .where(and(eq(sandboxObjects.id, id), eq(sandboxObjects.kind, kind)))
    .limit(1);
  return rows[0];
}

async function getCreatedObject(
  tx: Transaction,
  kind: SandboxObjectKind,
  dockerId: string,
): Promise<SandboxObjectRow | undefined> {
  const rows = await tx
    .select(OBJECT_COLUMNS)
    .from(sandboxObjects)
    .where(
      and(
        eq(sandboxObjects.kind, kind),
        eq(sandboxObjects.dockerId, dockerId),
        eq(sandboxObjects.status, "created"),
      ),
    )
    .limit(1);
  return rows[0];
}

/**
 * Depth DESC, then createdAt DESC: the reaper reaps the rows in order, and a
 * daemon-side parent-child dependency (none today, but `parent_id` and
 * `depth` allow for one) needs the child reaped before the parent. As in
 * {@link listObjectsForTask} and `listContainersForInstance`.
 */
async function listObjectsForInstance(
  tx: Transaction,
  kind: SandboxObjectKind,
  instanceId: string,
): Promise<readonly SandboxObjectRow[]> {
  return tx
    .select(OBJECT_COLUMNS)
    .from(sandboxObjects)
    .where(and(eq(sandboxObjects.kind, kind), eq(sandboxObjects.instanceId, instanceId)))
    .orderBy(desc(sandboxObjects.depth), desc(sandboxObjects.createdAt));
}

async function listObjectsForTask(
  tx: Transaction,
  kind: SandboxObjectKind,
  rootTaskId: string,
): Promise<readonly SandboxObjectRow[]> {
  return tx
    .select(OBJECT_COLUMNS)
    .from(sandboxObjects)
    .where(and(eq(sandboxObjects.kind, kind), eq(sandboxObjects.rootTaskId, rootTaskId)))
    .orderBy(desc(sandboxObjects.depth));
}

/**
 * The outcome of a `created → reaped` UPDATE that matched no row: the row is
 * already `reaped`, or missing, which no caller can reach.
 */
function staleOrThrow(
  kind: SandboxObjectKind,
  id: string,
  status: SandboxObjectStatus | undefined,
): SandboxObjectTransitionResult {
  return match(status)
    .with("reaped", (reaped) => ({ kind: "stale" as const, status: reaped }))
    .with(undefined, () => {
      throw new Error(`transition: no ${kind} row with id ${id}`);
    })
    .with("created", () => {
      throw new Error(`transition: ${kind} row ${id} is created but the UPDATE matched nothing`);
    })
    .exhaustive();
}
