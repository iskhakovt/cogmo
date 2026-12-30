import type Docker from "dockerode";
import type { Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { defineFunction } from "../temporal/flow/define.js";
import { heartbeating } from "../temporal/heartbeat.js";
import type { DockerFacade, ListedNetwork, ListedVolume } from "./docker-facade.js";
import { listEgressSocketInstances, removeEgressSocketInstance } from "./egress-sockets.js";
import type { ContainerRemoval } from "./kill-and-remove-container.js";
import { LABEL_INSTANCE, MANAGED_FILTER } from "./labels.js";
import { markContainerExited } from "./mark-container-exited.js";
import { type ContainerReap, reapContainer, reapDiscoveredContainer } from "./reap-container.js";
import { reapDiscoveredNetwork, reapNetwork } from "./reap-network.js";
import {
  boundedDaemonCall,
  countRemoved,
  logReapError,
  REAPER_LOCK_WAIT_MS,
  type ReapObjectError,
  storeCall,
} from "./reap-sandbox-object.js";
import {
  type ListedVolumeOutcome,
  type ReapVolumeOutcome,
  reapListedVolume,
  reapVolume,
} from "./reap-volume.js";
import { isCreatedObject, isLiveContainer, type SandboxStore } from "./store/index.js";
import type { NameLockTimedOut, VolumeNameLock } from "./volume-name-lock.js";

const log = logger.child({ component: "sandbox.reaper" });

/**
 * How long the orphan pass leaves a container that is labelled with a live
 * instance and has no row: the gap between a create's daemon answer and
 * its row insert, in the supervisor or the proxy, is one round trip.
 */
const ROWLESS_GRACE_MS = 2 * 60_000;

/** What the orphan and stale passes read of a listed container. */
type ListedContainer = Pick<Docker.ContainerInfo, "Id" | "Labels" | "Created">;

/**
 * Cron reaper for the sandbox module. Runs three passes per tick:
 *
 * 1. **TTL pass.** Every container/network/volume owned by the current
 *    Cogmo instance whose `ttl_expires_at` is in the past gets reaped.
 *    Containers are killed in cascade order (depth DESC) so a parent
 *    isn't removed while a child still references its namespace.
 *
 * 2. **Orphan pass.** Walks every container the daemon reports as
 *    `cogmo.managed=true`. Anything stamped with an instance id that
 *    isn't live (or isn't a known Cogmo instance at all) gets reaped at
 *    once, and so does one with no matching DB row once it is 2 minutes
 *    old. Catches:
 *    - Containers from a previous Cogmo run that crashed before
 *      graceful shutdown.
 *    - Containers created by Docker whose row insert failed, in the
 *      supervisor or the proxy, and whose removal failed too. The grace
 *      window leaves alone a create between the daemon's answer and its
 *      row insert.
 *
 * 3. **Stale DB pass.** Rows the DB still considers live but the
 *    daemon doesn't know about — most often a manual `docker rm`
 *    outside Cogmo's control. Mark them `exited` (no exit code; the
 *    daemon never reported one) so admission accounting frees the
 *    slot.
 *
 * Networks and volumes follow the containers, so endpoints and mounts are
 * gone first (design/sandbox.md → Network and volume state machine): the
 * TTL pass reaps this instance's expired `created` rows through
 * `reapNetwork` and `reapVolume`, and the orphan pass lists `cogmo.managed`
 * networks and volumes as it lists containers. A volume is reaped under its
 * name's lock, tried for 5 seconds; a busy name waits for the next tick.
 *
 * The orphan pass ends by removing each closed instance's directory of
 * egress sockets (design/skills-egress.md → Egress proxy → Session socket).
 *
 * Every status write is a conditional transition from the status the
 * pass read (design/sandbox.md → Container state machine), so a row a
 * cascade or an overlapping tick finished first is left as it is and
 * not counted. A second tick for the same row is a no-op: the filters
 * exclude rows already terminal.
 *
 * Scoped to the **current instance** for the TTL + stale passes — two
 * Cogmo instances on the same host shouldn't race each other for
 * each other's containers. The orphan pass is necessarily cross-
 * instance because it discovers from Docker side; the
 * `cogmo.instance` label check ensures we only reap our own past
 * runs, not the live containers of a peer instance.
 */
export interface ReaperDeps {
  docker: DockerFacade;
  store: SandboxStore;
  runInTx: Transactor;
  instanceId: string;
  /** The process's volume name lock, shared by the Local-Docker client and the reaper. */
  volumeNameLock: VolumeNameLock;
  /** Host directory of the backend's sockets, where the orphan pass finds closed instances' egress sockets. */
  socketDir: string;
  /** Override for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
}

export interface ReapResult {
  ttlReaped: number;
  orphansReaped: number;
  staleMarked: number;
  networksReaped: number;
  volumesReaped: number;
}

const ZERO_RESULT: ReapResult = {
  ttlReaped: 0,
  orphansReaped: 0,
  staleMarked: 0,
  networksReaped: 0,
  volumesReaped: 0,
};

export async function runReap(deps: ReaperDeps): Promise<ReapResult> {
  const now = (deps.now ?? (() => new Date()))();
  const result: ReapResult = { ...ZERO_RESULT };

  // 1. TTL pass — containers
  const ourContainers = await deps.runInTx((tx) =>
    deps.store.listContainersForInstance(tx, deps.instanceId),
  );
  const expired = ourContainers
    .filter((c) => c.ttlExpiresAt.getTime() < now.getTime())
    .filter(isLiveContainer)
    .sort((a, b) => b.depth - a.depth);
  for (const row of expired) {
    const outcome = await reapContainer(deps, {
      id: row.id,
      dockerId: row.dockerId,
      reason: "ttl_expired",
      at: now,
    });
    result.ttlReaped += outcome.match(counted, (e) => {
      log.warn(
        { err: e.error, op: e.op, dockerId: row.dockerId },
        "reaper ttl pass: kill+remove failed",
      );
      return 0;
    });
  }

  // 2. Orphan pass — discover from Docker side. The dockerListOk flag
  // gates the stale-DB pass below: if listContainers failed or was cut
  // off at its 30-second bound, an empty `dockerContainers` array is
  // indistinguishable from "no containers", and the stale pass would mark
  // every live row `exited`. Skip the stale pass when we don't have a
  // trusted Docker view.
  const listed = await boundedDaemonCall((abortSignal) =>
    deps.docker.listContainers({ all: true, filters: MANAGED_FILTER, abortSignal }),
  );
  if (listed.isErr()) {
    log.warn({ err: listed.error.error }, "reaper orphan pass: docker.listContainers failed");
  }
  const dockerListOk = listed.isOk();
  const dockerContainers: ReadonlyArray<ListedContainer> = listed.unwrapOr([]);

  const liveInstanceIds = new Set(
    (await deps.runInTx((tx) => deps.store.listLiveInstances(tx))).map((i) => i.id),
  );
  for (const c of dockerContainers) {
    const dbRow = await deps.runInTx((tx) => deps.store.getContainerByDockerId(tx, c.Id));
    const orphan = isOrphan(
      {
        stamped: c.Labels?.[LABEL_INSTANCE],
        hasRow: dbRow !== undefined,
        createdMs: c.Created * 1000,
      },
      liveInstanceIds,
      now,
    );
    if (!orphan) continue;
    // Counted per daemon object: the listing proved it existed, whatever
    // its row says.
    const outcome = await reapDiscoveredContainer(deps, {
      dockerId: c.Id,
      row: dbRow,
      reason: "dead_instance",
      at: now,
    });
    result.orphansReaped += outcome.match(removedCount, (e) => {
      log.warn(
        { err: e.error, op: e.op, dockerId: c.Id },
        "reaper orphan pass: kill+remove failed",
      );
      return 0;
    });
  }

  // 3. Stale DB pass — rows we think are live but Docker doesn't know about.
  // Only safe to run if we successfully read the Docker side; otherwise
  // every live row would look "missing from Docker" and get marked exited.
  if (dockerListOk) {
    const dockerIdSet = new Set(dockerContainers.map((c) => c.Id));
    for (const row of ourContainers) {
      if (!isLiveContainer(row)) continue;
      // Rows the TTL pass handled this tick are its outcome, not this
      // pass's: reaped, or left for the next tick after a failed kill.
      if (expired.some((e) => e.id === row.id)) continue;
      if (dockerIdSet.has(row.dockerId)) continue;
      const outcome = await markContainerExited(deps, {
        id: row.id,
        dockerId: row.dockerId,
        from: row.status,
        at: now,
      });
      result.staleMarked += counted(outcome);
    }
  }

  // 4. Networks and volumes — TTL pass for the current instance, after its containers.
  result.networksReaped = await reapExpiredNetworks(deps, now);
  result.volumesReaped = await reapExpiredVolumes(deps, now);

  // 5. Networks and volumes — orphan pass, after the containers' one.
  result.orphansReaped += await reapOrphanNetworks(deps, now);
  result.orphansReaped += await reapOrphanVolumes(deps, now);

  // 6. Egress sockets — orphan pass, by instance.
  await removeClosedEgressSockets(deps);

  return result;
}

/** What the orphan pass judges of a daemon object. */
interface Discovered {
  /** The object's `cogmo.instance` label. */
  stamped: string | undefined;
  /** Whether a row records the object. */
  hasRow: boolean;
  /** The daemon's create time; `NaN` when it sent none it could parse, which never passes the grace window. */
  createdMs: number;
}

/**
 * An orphan has no instance label, or one naming an instance that is not
 * live, or no row once the grace window has passed.
 */
function isOrphan(object: Discovered, liveInstanceIds: ReadonlySet<string>, now: Date): boolean {
  if (object.stamped === undefined || !liveInstanceIds.has(object.stamped)) return true;
  if (object.hasRow) return false;
  return now.getTime() - object.createdMs >= ROWLESS_GRACE_MS;
}

/** This instance's expired `created` network rows, each reaped; counts the transitions made. */
async function reapExpiredNetworks(deps: ReaperDeps, now: Date): Promise<number> {
  const listed = await storeCall(deps.runInTx, (tx) =>
    deps.store.listNetworksForInstance(tx, deps.instanceId),
  );
  if (listed.isErr())
    return uncounted(listed.error, deps.instanceId, "reaper ttl pass: network rows unread");
  let reaped = 0;
  for (const row of listed.value) {
    if (!isCreatedObject(row) || row.ttlExpiresAt.getTime() >= now.getTime()) continue;
    const outcome = await reapNetwork(deps, {
      id: row.id,
      dockerId: row.dockerId,
      reason: "ttl_expired",
    });
    reaped += outcome.match(
      (o) =>
        match(o)
          .with({ kind: "reaped" }, () => 1)
          .with({ kind: "gone" }, { kind: "stale" }, () => 0)
          .with({ kind: "in_use" }, () => {
            log.info(
              { dockerId: row.dockerId },
              "reaper ttl pass: network in use, retrying next tick",
            );
            return 0;
          })
          .exhaustive(),
      (e) => uncounted(e, row.dockerId, "reaper ttl pass: network reap failed"),
    );
  }
  return reaped;
}

/**
 * This instance's expired `created` volume rows, each reaped under its
 * name's lock; a busy name is left to the next tick. Counts the
 * transitions made.
 */
async function reapExpiredVolumes(deps: ReaperDeps, now: Date): Promise<number> {
  const listed = await storeCall(deps.runInTx, (tx) =>
    deps.store.listVolumesForInstance(tx, deps.instanceId),
  );
  if (listed.isErr())
    return uncounted(listed.error, deps.instanceId, "reaper ttl pass: volume rows unread");
  let reaped = 0;
  for (const row of listed.value) {
    if (!isCreatedObject(row) || row.ttlExpiresAt.getTime() >= now.getTime()) continue;
    const locked = await deps.volumeNameLock.withName(
      row.dockerId,
      { waitMs: REAPER_LOCK_WAIT_MS },
      (held) =>
        reapVolume(deps, { id: row.id, dockerId: row.dockerId, reason: "ttl_expired", held }),
    );
    reaped += countVolumeReap(locked, row.dockerId);
  }
  return reaped;
}

function countVolumeReap(
  locked: Result<Result<ReapVolumeOutcome, ReapObjectError>, NameLockTimedOut>,
  name: string,
): number {
  if (locked.isErr()) return logBusy(locked.error, "reaper ttl pass");
  return locked.value.match(
    (o) =>
      match(o)
        .with({ kind: "reaped" }, () => 1)
        .with({ kind: "superseded" }, { kind: "stale" }, () => 0)
        .with({ kind: "in_use" }, () => {
          log.info({ name }, "reaper ttl pass: volume in use, retrying next tick");
          return 0;
        })
        .exhaustive(),
    (e) => uncounted(e, name, "reaper ttl pass: volume reap failed"),
  );
}

/**
 * Every listed `cogmo.managed` network that is an orphan, removed and its
 * row reaped (`dead_instance`). Counts each network removed.
 */
async function reapOrphanNetworks(deps: ReaperDeps, now: Date): Promise<number> {
  const listed = await boundedDaemonCall((abortSignal) =>
    deps.docker.listNetworks({ filters: MANAGED_FILTER, abortSignal }),
  );
  if (listed.isErr()) {
    log.warn({ err: listed.error.error }, "reaper orphan pass: docker.listNetworks failed");
    return 0;
  }
  const live = await readLiveInstanceIds(deps);
  if (live.isErr())
    return uncounted(live.error, deps.instanceId, "reaper orphan pass: live instances unread");
  const liveInstanceIds = live.value;
  let removed = 0;
  for (const network of listed.value) {
    removed += await reapOrphanNetwork(deps, network, liveInstanceIds, now);
  }
  return removed;
}

async function reapOrphanNetwork(
  deps: ReaperDeps,
  network: ListedNetwork,
  liveInstanceIds: ReadonlySet<string>,
  now: Date,
): Promise<number> {
  const read = await storeCall(deps.runInTx, (tx) =>
    deps.store.getNetworkByDockerId(tx, network.Id),
  );
  if (read.isErr())
    return uncounted(read.error, network.Id, "reaper orphan pass: network row unread");
  const row = read.value;
  const orphan = isOrphan(
    {
      stamped: network.Labels?.[LABEL_INSTANCE],
      hasRow: row !== undefined,
      createdMs: Date.parse(network.Created),
    },
    liveInstanceIds,
    now,
  );
  if (!orphan) return 0;
  const outcome = await reapDiscoveredNetwork(deps, {
    dockerId: network.Id,
    row,
    reason: "dead_instance",
  });
  return outcome.match(
    (o) => countRemoved(o, network.Id, "reaper orphan pass: network in use, retrying next tick"),
    (e) => uncounted(e, network.Id, "reaper orphan pass: network reap failed"),
  );
}

/**
 * Every listed `cogmo.managed` volume that is an orphan, judged under its
 * name's lock by its re-inspected labels and `CreatedAt`, removed and its
 * `created` row reaped (`dead_instance`). A busy name is left to the next
 * tick. Counts each volume removed.
 */
async function reapOrphanVolumes(deps: ReaperDeps, now: Date): Promise<number> {
  const listed = await boundedDaemonCall((abortSignal) =>
    deps.docker.listVolumes({ filters: MANAGED_FILTER, abortSignal }),
  );
  if (listed.isErr()) {
    log.warn({ err: listed.error.error }, "reaper orphan pass: docker.listVolumes failed");
    return 0;
  }
  const live = await readLiveInstanceIds(deps);
  if (live.isErr())
    return uncounted(live.error, deps.instanceId, "reaper orphan pass: live instances unread");
  const liveInstanceIds = live.value;
  let removed = 0;
  for (const volume of listed.value.Volumes ?? []) {
    removed += await reapOrphanVolume(deps, volume, liveInstanceIds, now);
  }
  return removed;
}

async function reapOrphanVolume(
  deps: ReaperDeps,
  volume: ListedVolume,
  liveInstanceIds: ReadonlySet<string>,
  now: Date,
): Promise<number> {
  const locked = await deps.volumeNameLock.withName(
    volume.Name,
    { waitMs: REAPER_LOCK_WAIT_MS },
    (held) =>
      reapListedVolume(deps, {
        name: volume.Name,
        listedInstance: volume.Labels?.[LABEL_INSTANCE],
        reason: "dead_instance",
        held,
        qualifies: (inspected, row) =>
          isOrphan(
            {
              stamped: inspected.Labels?.[LABEL_INSTANCE],
              hasRow: row !== undefined,
              createdMs: Date.parse(inspected.CreatedAt ?? ""),
            },
            liveInstanceIds,
            now,
          ),
      }),
  );
  if (locked.isErr()) return logBusy(locked.error, "reaper orphan pass");
  return locked.value.match(
    (o: ListedVolumeOutcome) =>
      match(o)
        .with({ kind: "left" }, () => 0)
        .with({ kind: "removed" }, { kind: "gone" }, { kind: "in_use" }, (d) =>
          countRemoved(d, volume.Name, "reaper orphan pass: volume in use, retrying next tick"),
        )
        .exhaustive(),
    (e) => uncounted(e, volume.Name, "reaper orphan pass: volume reap failed"),
  );
}

/** Remove the egress sockets of each instance whose row is closed; one with no row here is left alone. */
async function removeClosedEgressSockets(deps: ReaperDeps): Promise<void> {
  try {
    for (const id of await listEgressSocketInstances(deps.socketDir)) {
      const instance = await deps.runInTx((tx) => deps.store.getInstance(tx, id));
      if (instance === undefined || instance.stoppedAt === null) continue;
      await removeEgressSocketInstance(deps.socketDir, id).catch((err: unknown) => {
        log.warn(
          { err, instanceId: id },
          "reaper orphan pass: egress sockets not removed, retrying next tick",
        );
      });
    }
  } catch (err) {
    log.warn({ err }, "reaper orphan pass: egress sockets not listed, retrying next tick");
  }
}

/**
 * The instances live now. Read after each listing, so an instance that
 * booted before its objects were listed is live to the pass that judges them.
 */
async function readLiveInstanceIds(
  deps: ReaperDeps,
): Promise<Result<ReadonlySet<string>, ReapObjectError>> {
  const read = await storeCall(deps.runInTx, (tx) => deps.store.listLiveInstances(tx));
  return read.map((instances) => new Set(instances.map((i) => i.id)));
}

/** A failed reap counts nothing; it is logged and retried next tick. */
function uncounted(e: ReapObjectError, id: string, msg: string): 0 {
  logReapError(e, id, msg);
  return 0;
}

/** A name busy for the whole wait is the next tick's. */
function logBusy(failure: NameLockTimedOut, pass: string): 0 {
  log.info(
    { name: failure.name, reason: failure.kind },
    `${pass}: volume name busy, retrying next tick`,
  );
  return 0;
}

/**
 * A DB-driven pass counts the rows it finished; a row another path finished
 * is its count, and a row whose removal is still in progress is the next
 * tick's.
 */
function counted(outcome: ContainerReap): 0 | 1 {
  return match(outcome)
    .with({ kind: "transitioned" }, () => 1 as const)
    .with({ kind: "stale" }, { kind: "removal_in_progress" }, () => 0 as const)
    .exhaustive();
}

/** An orphan the daemon confirmed gone counts; one still being removed is the next tick's. */
function removedCount(removal: ContainerRemoval["kind"]): 0 | 1 {
  return match(removal)
    .with("gone", () => 1 as const)
    .with("removal_in_progress", () => 0 as const)
    .exhaustive();
}

/**
 * Every minute, the shortest interval a cron expresses, `sandboxReaperWorkflow`
 * (`reaper.workflow.ts`) runs one reap. design/sandbox.md targets every 30s;
 * at personal scale a TTL-expired container spends at worst an extra minute
 * idle before reap.
 */
export const sandboxReaperFunction = defineFunction({
  id: "sandbox-reaper",
  workflowType: "sandboxReaperWorkflow",
  cron: { schedule: "* * * * *", paused: false },
});

/** One tick: what it reaped, or nothing where no sandbox daemon is configured. */
export type SandboxReapOutcome = { kind: "no_sandbox" } | ({ kind: "reaped" } & ReapResult);

export interface SandboxReaperActivities {
  reapSandbox(): Promise<SandboxReapOutcome>;
}

/** `deps` is null when no sandbox daemon is configured, and each tick does nothing. */
export function createSandboxReaperActivities(deps: ReaperDeps | null): SandboxReaperActivities {
  return {
    async reapSandbox() {
      if (deps === null) return { kind: "no_sandbox" };
      const result = await heartbeating(() => runReap(deps));
      const total =
        result.ttlReaped +
        result.orphansReaped +
        result.staleMarked +
        result.networksReaped +
        result.volumesReaped;
      if (total > 0) {
        log.info({ ...result }, "reaper tick: cleaned up");
      }
      return { kind: "reaped", ...result };
    },
  };
}
