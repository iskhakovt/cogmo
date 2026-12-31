import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import { sql } from "drizzle-orm";
import { err } from "neverthrow";
import { match } from "ts-pattern";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import { expectDefined } from "../test/assertions.js";
import {
  fakeAbortSignalTimeout,
  type HungDaemonCall,
  hungDaemonCall,
} from "../test/hung-daemon-call.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import type { DockerFacade } from "./docker-facade.js";
import { egressInstanceDir, listEgressSocketInstances } from "./egress-sockets.js";
import { createSandboxReaperActivities, runReap, sandboxReaperFunction } from "./reaper.js";
import { type ContainerTransition, DrizzleSandboxStore } from "./store/index.js";
import type { ContainerLabels, ResourceLimits } from "./types.js";
import { InMemoryVolumeNameLock, type VolumeNameLock } from "./volume-name-lock.js";

vi.mock("../temporal/heartbeat.js", () => ({
  heartbeating: <T>(work: (signal: AbortSignal) => Promise<T>) =>
    work(new AbortController().signal),
}));

const RESOURCE_LIMITS: ResourceLimits = {
  cpus: 0.5,
  memory_bytes: 256 * 1024 * 1024,
  pids: 64,
};

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleSandboxStore;
let instanceId: string;
let socketDir: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleSandboxStore();
  socketDir = await mkdtemp(join(tmpdir(), "cogmo-reaper-"));
});

beforeEach(async () => {
  const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
  instanceId = inst.id;
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
  await rm(socketDir, { recursive: true, force: true });
});

const TASK_ID = "019d0000-0000-7000-8000-000000000001";

function labels(extra: Partial<ContainerLabels> = {}): ContainerLabels {
  return {
    "cogmo.managed": "true",
    "cogmo.instance": instanceId,
    "cogmo.root_task": TASK_ID,
    "cogmo.parent": "",
    "cogmo.depth": "0",
    ...extra,
  };
}

interface DockerSideContainer {
  Id: string;
  /** The daemon's create time, in Unix seconds. */
  Created: number;
  Labels?: Record<string, string>;
}

/**
 * Stub Docker enough to drive the reaper. Tracks killed/removed ids per
 * resource so tests can assert order + count.
 */
function fakeDocker(
  opts: {
    containers?: DockerSideContainer[];
    failKill?: Map<string, number>;
    failRemove?: Map<string, number>;
    /** Runs before a kill is recorded — simulates another path finishing the row mid-pass. */
    onKill?: (id: string) => Promise<void>;
    /** Runs before `listContainers` answers — same purpose, between the TTL read and the stale pass. */
    onList?: () => Promise<void>;
    networks?: DockerSideNetwork[];
    /** The daemon's volumes, which `listVolumes` lists and `getVolume(name).inspect` reads; a name not here is a 404. */
    volumes?: DockerSideVolume[];
    /** What a volume's inspect answers instead of its listing, as after an out-of-band replace; `gone` is a 404. */
    reinspect?: Map<string, DockerSideVolume | "gone">;
    /** Networks whose id no network has any longer, for the reap's lookup by id. */
    absentNetworks?: ReadonlySet<string>;
    failNetworkRemove?: Map<string, number>;
    failVolumeRemove?: Map<string, number>;
    /** Runs before a network remove is recorded — another path finishing the row mid-pass. */
    onNetworkRemove?: (id: string) => Promise<void>;
    /** A container listing the daemon never answers. */
    hungListing?: HungDaemonCall;
    /** A container kill the daemon never answers, for every container. */
    hungKill?: HungDaemonCall;
  } = {},
): {
  docker: DockerFacade;
  killCalls: string[];
  removeCalls: string[];
  networkRemoveCalls: string[];
  volumeRemoveCalls: string[];
} {
  const killCalls: string[] = [];
  const removeCalls: string[] = [];
  const networkRemoveCalls: string[] = [];
  const volumeRemoveCalls: string[] = [];
  const containers = opts.containers ?? [];
  const docker = {
    listContainers: vi.fn(async (listing?: Docker.ContainerListOptions) => {
      if (opts.hungListing !== undefined) return opts.hungListing.call(listing);
      await opts.onList?.();
      return containers;
    }),
    getContainer: (id: string) => ({
      kill: vi.fn(async (killing?: { abortSignal?: AbortSignal }) => {
        if (opts.hungKill !== undefined) return opts.hungKill.call(killing);
        await opts.onKill?.(id);
        const code = opts.failKill?.get(id);
        if (code !== undefined) {
          throw Object.assign(new Error("nope"), { statusCode: code });
        }
        killCalls.push(id);
      }),
      remove: vi.fn(async () => {
        const code = opts.failRemove?.get(id);
        if (code !== undefined) {
          throw Object.assign(new Error("nope"), { statusCode: code });
        }
        removeCalls.push(id);
      }),
    }),
    listNetworks: vi.fn(async (listing?: Docker.NetworkListOptions) => {
      // A reap's lookup by id finds the network unless the test made it absent.
      const byId = typeof listing?.filters === "object" ? listing.filters.id : undefined;
      if (byId === undefined) return opts.networks ?? [];
      return byId
        .filter((id) => !opts.absentNetworks?.has(id))
        .map((id) => ({ Id: id, Created: "2026-04-27T11:00:00Z", Labels: labels() }));
    }),
    listVolumes: vi.fn(async () => ({ Volumes: opts.volumes ?? [], Warnings: [] })),
    getNetwork: (id: string) => ({
      remove: vi.fn(async () => {
        await opts.onNetworkRemove?.(id);
        const code = opts.failNetworkRemove?.get(id);
        if (code !== undefined) {
          throw Object.assign(new Error("nope"), { statusCode: code });
        }
        networkRemoveCalls.push(id);
      }),
    }),
    getVolume: (name: string) => ({
      inspect: vi.fn(async () => {
        const replaced = opts.reinspect?.get(name);
        const found =
          replaced === undefined
            ? (opts.volumes ?? []).find((v) => v.Name === name)
            : replaced === "gone"
              ? undefined
              : replaced;
        if (found === undefined || volumeRemoveCalls.includes(name)) {
          throw Object.assign(new Error("no such volume"), { statusCode: 404 });
        }
        return found;
      }),
      remove: vi.fn(async () => {
        const code = opts.failVolumeRemove?.get(name);
        if (code !== undefined) {
          throw Object.assign(new Error("nope"), { statusCode: code });
        }
        volumeRemoveCalls.push(name);
      }),
    }),
  };
  return {
    docker: docker as any,
    killCalls,
    removeCalls,
    networkRemoveCalls,
    volumeRemoveCalls,
  };
}

interface DockerSideNetwork {
  Id: string;
  /** The daemon's create time, RFC 3339. */
  Created: string;
  Labels?: Record<string, string>;
}

interface DockerSideVolume {
  Name: string;
  /** The daemon's create time, RFC 3339. */
  CreatedAt: string;
  Labels: Record<string, string> | null;
}

const NOW = () => new Date("2026-04-27T12:00:00Z");

/** A daemon `Created` time, in Unix seconds, `ms` before the fake `NOW`. */
function createdAgo(ms: number): number {
  return Math.floor((NOW().getTime() - ms) / 1000);
}

/** Created an hour before the fake `NOW`: past any grace window. */
const LONG_AGO = createdAgo(60 * 60_000);

/** One tick with this file's store, instance and clock. */
function reap(docker: DockerFacade, opts: { volumeNameLock?: VolumeNameLock } = {}) {
  const volumeNameLock = opts.volumeNameLock ?? new InMemoryVolumeNameLock();
  return runReap({ docker, store, runInTx: tx, instanceId, volumeNameLock, socketDir, now: NOW });
}

/** A daemon whose container listing fails and whose every other call succeeds empty. */
function listingDownDocker(): DockerFacade {
  const docker = mock<DockerFacade>();
  docker.listContainers.mockRejectedValue(new Error("daemon down"));
  docker.getContainer.mockReturnValue(mock<ReturnType<DockerFacade["getContainer"]>>());
  docker.listNetworks.mockResolvedValue([]);
  docker.listVolumes.mockResolvedValue({ Volumes: [] });
  return docker;
}

async function insertContainer(opts: {
  dockerId: string;
  /** TTL offset relative to the fake `NOW` — negative = expired. */
  ttlMs: number;
  status?: "starting" | "running" | "exited" | "reaped";
  depth?: number;
  rootTaskId?: string;
  instanceId?: string;
  parentId?: string | null;
}): Promise<string> {
  const row = await tx((trx) =>
    store.insertContainer(trx, {
      dockerId: opts.dockerId,
      parentId: opts.parentId ?? null,
      rootTaskId: opts.rootTaskId ?? TASK_ID,
      depth: opts.depth ?? 0,
      image: "img",
      runtime: "runc",
      labels: labels(),
      resourceLimits: RESOURCE_LIMITS,
      ttlExpiresAt: new Date(NOW().getTime() + opts.ttlMs),
      instanceId: opts.instanceId ?? instanceId,
    }),
  );
  // Walk the row through the state machine to the requested status.
  const steps: ContainerTransition[] = match(opts.status)
    .with(undefined, "starting", () => [])
    .with("running", () => [{ from: "starting" as const, to: "running" as const }])
    .with("exited", () => [
      { from: "starting" as const, to: "running" as const },
      { from: "running" as const, to: "exited" as const },
    ])
    .with("reaped", () => [
      { from: "starting" as const, to: "running" as const },
      { to: "reaped" as const, reason: "cascade" as const },
    ])
    .exhaustive();
  for (const step of steps) {
    await tx((trx) => store.transitionContainerStatus(trx, { id: row.id, at: NOW(), ...step }));
  }
  return row.id;
}

describe("runReap — TTL pass", () => {
  it("reaps containers whose TTL has expired and were running", async () => {
    const dockerSide: DockerSideContainer[] = [{ Id: "c1", Created: LONG_AGO, Labels: labels() }];
    const { docker, killCalls, removeCalls } = fakeDocker({ containers: dockerSide });
    const cogmoId = await insertContainer({
      dockerId: "c1",
      ttlMs: -1000, // expired 1s ago (relative to real now; test uses fake now anyway)
      status: "running",
    });

    const result = await reap(docker);
    expect(result.ttlReaped).toBe(1);
    expect(killCalls).toEqual(["c1"]);
    expect(removeCalls).toEqual(["c1"]);
    const reloaded = await tx((trx) => store.getContainer(trx, cogmoId));
    expect(reloaded?.status).toBe("reaped");
    expect(reloaded?.reapedReason).toBe("ttl_expired");
  });

  it.each([
    { code: 304, label: "304 ('container already stopped')" },
    { code: 409, label: "409 ('container is not running')" },
    { code: 404, label: "404 ('no such container')" },
  ])("swallows kill rejection with statusCode $label", async ({ code }) => {
    const { docker, removeCalls } = fakeDocker({
      containers: [{ Id: "c-gone", Created: LONG_AGO, Labels: labels() }],
      failKill: new Map([["c-gone", code]]),
    });
    const cogmoId = await insertContainer({
      dockerId: "c-gone",
      ttlMs: -1000,
      status: "running",
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(1);
    expect(removeCalls).toEqual(["c-gone"]);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("reaped");
  });

  it("swallows remove rejection with statusCode 404 ('no such container')", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-rm-race", Created: LONG_AGO, Labels: labels() }],
      failRemove: new Map([["c-rm-race", 404]]),
    });
    const cogmoId = await insertContainer({
      dockerId: "c-rm-race",
      ttlMs: -1000,
      status: "running",
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(1);
    expect(killCalls).toEqual(["c-rm-race"]);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("reaped");
  });

  it("leaves a row whose removal is in progress (409) live for the next tick", async () => {
    // 409 is moby's `SetRemovalInProgress` race-protection (daemon/delete.go);
    // fires when reaper + `deleteByTaskId` hit the same container.
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-rm-race", Created: LONG_AGO, Labels: labels() }],
      failRemove: new Map([["c-rm-race", 409]]),
    });
    const cogmoId = await insertContainer({
      dockerId: "c-rm-race",
      ttlMs: -1000,
      status: "running",
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(0);
    expect(killCalls).toEqual(["c-rm-race"]);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("running");
  });

  it("does not reap containers with future TTL", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-fresh", Created: LONG_AGO, Labels: labels() }],
    });
    await insertContainer({ dockerId: "c-fresh", ttlMs: 60_000, status: "running" });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(0);
    expect(killCalls).toEqual([]);
  });

  it("kills children before parents (depth DESC)", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [
        { Id: "parent", Created: LONG_AGO, Labels: labels() },
        { Id: "child", Created: LONG_AGO, Labels: labels() },
      ],
    });
    const parentId = await insertContainer({
      dockerId: "parent",
      ttlMs: -1000,
      status: "running",
      depth: 0,
    });
    await insertContainer({
      dockerId: "child",
      ttlMs: -1000,
      status: "running",
      depth: 1,
      parentId,
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(2);
    expect(killCalls).toEqual(["child", "parent"]);
  });

  it("skips already-reaped rows on re-tick (idempotent)", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-old", Created: LONG_AGO, Labels: labels() }],
    });
    await insertContainer({
      dockerId: "c-old",
      ttlMs: -10_000,
      status: "reaped",
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(0);
    expect(killCalls).toEqual([]);
  });

  it("does NOT reap a container whose TTL is exactly now() (filter uses strict <)", async () => {
    // Boundary case: a container whose TTL lands precisely on the reaper's
    // current clock should remain alive for one more tick. The filter at
    // reaper.ts:75 uses `< now`, not `<=`. A regression to `<=` would
    // shave a minute off every container's effective TTL — small in
    // absolute terms but a silent contract drift.
    const cogmoId = await insertContainer({
      dockerId: "c-boundary",
      ttlMs: 0, // expires_at === NOW()
      status: "running",
    });
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-boundary", Created: LONG_AGO, Labels: labels() }],
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(0);
    expect(killCalls).toEqual([]);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("running");
  });
});

describe("runReap — orphan pass", () => {
  it("reaps a container labelled with a dead instance id", async () => {
    const deadInstance = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 99 }));
    await tx((trx) => store.closeInstance(trx, deadInstance.id));
    const { docker, killCalls, removeCalls } = fakeDocker({
      containers: [
        {
          Id: "c-orphan",
          Created: LONG_AGO,
          Labels: { ...labels(), "cogmo.instance": deadInstance.id },
        },
      ],
    });
    // No DB row for c-orphan — purely Docker-side discovery.
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(1);
    expect(killCalls).toEqual(["c-orphan"]);
    expect(removeCalls).toEqual(["c-orphan"]);
  });

  it("reaps a container with no cogmo.instance label", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [
        {
          Id: "c-bare",
          Created: LONG_AGO,
          Labels: { "cogmo.managed": "true" }, // missing cogmo.instance
        },
      ],
    });
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(1);
    expect(killCalls).toEqual(["c-bare"]);
  });

  it("reaps a Docker container that has no DB row (orphan create)", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-no-db", Created: LONG_AGO, Labels: labels() }],
    });
    // No insertContainer for c-no-db.
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(1);
    expect(killCalls).toEqual(["c-no-db"]);
  });

  it("skips a rowless container labelled with the live instance while it is under 2 minutes old", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-inserting", Created: createdAgo(119_000), Labels: labels() }],
    });
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(0);
    expect(killCalls).toEqual([]);
  });

  it("reaps a rowless container labelled with the live instance once 2 minutes have passed", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-rowless", Created: createdAgo(120_000), Labels: labels() }],
    });
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(1);
    expect(killCalls).toEqual(["c-rowless"]);
  });

  it("reaps a fresh container labelled with a dead instance at once", async () => {
    const deadInstance = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 99 }));
    await tx((trx) => store.closeInstance(trx, deadInstance.id));
    const { docker, killCalls } = fakeDocker({
      containers: [
        {
          Id: "c-fresh-dead",
          Created: createdAgo(1_000),
          Labels: { ...labels(), "cogmo.instance": deadInstance.id },
        },
      ],
    });
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(1);
    expect(killCalls).toEqual(["c-fresh-dead"]);
  });

  it("leaves a fresh rowless container labelled with a prior instance whose row is still open", async () => {
    // A crash between the daemon's 201 and the insert leaves the instance row
    // open, which counts as live until boot reconcile closes it.
    const crashed = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 98 }));
    const { docker, killCalls } = fakeDocker({
      containers: [
        {
          Id: "c-crashed-create",
          Created: createdAgo(10_000),
          Labels: { ...labels(), "cogmo.instance": crashed.id },
        },
      ],
    });
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(0);
    expect(killCalls).toEqual([]);
  });

  it("does NOT reap a healthy container (live instance + DB row present)", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-good", Created: LONG_AGO, Labels: labels() }],
    });
    await insertContainer({ dockerId: "c-good", ttlMs: 60_000, status: "running" });
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(0);
    expect(killCalls).toEqual([]);
  });

  it("marks the DB row reaped when an orphan with a stale-instance row is killed", async () => {
    const deadInstance = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 99 }));
    await tx((trx) => store.closeInstance(trx, deadInstance.id));
    const cogmoId = await insertContainer({
      dockerId: "c-stale-row",
      ttlMs: 60_000,
      status: "running",
      instanceId: deadInstance.id,
    });
    const { docker } = fakeDocker({
      containers: [
        {
          Id: "c-stale-row",
          Created: LONG_AGO,
          Labels: { ...labels(), "cogmo.instance": deadInstance.id },
        },
      ],
    });
    const result = await reap(docker);
    expect(result.orphansReaped).toBe(1);
    const row = await tx((trx) => store.getContainer(trx, cogmoId));
    expect(row?.status).toBe("reaped");
    expect(row?.reapedReason).toBe("dead_instance");
  });
});

describe("runReap — stale DB pass", () => {
  it("marks a row exited when it's not in Docker's listing anymore", async () => {
    const cogmoId = await insertContainer({
      dockerId: "c-vanished",
      ttlMs: 60_000,
      status: "running",
    });
    const { docker } = fakeDocker({ containers: [] });
    const result = await reap(docker);
    expect(result.staleMarked).toBe(1);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("exited");
  });

  it("does not double-count rows the TTL pass just reaped", async () => {
    await insertContainer({ dockerId: "c-double", ttlMs: -1000, status: "running" });
    const { docker } = fakeDocker({
      containers: [{ Id: "c-double", Created: LONG_AGO, Labels: labels() }],
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(1);
    expect(result.staleMarked).toBe(0);
  });
});

describe("runReap — a row another path already finished", () => {
  // Between a pass reading a row and writing its terminal status, a cascade
  // (`deleteByTaskId`) or the previous tick can finish the same row. The
  // write is conditional on the status the pass read, so the row keeps the
  // terminal state and timestamp the other path gave it.
  const EARLIER = "2026-04-27T11:00:00.000Z";

  async function reapedElsewhere(id: string): Promise<void> {
    await db.execute(
      sql`UPDATE containers SET status = 'reaped', reaped_reason = 'cascade', exited_at = ${EARLIER}::timestamptz WHERE id = ${id}`,
    );
  }

  it("TTL pass: a row reaped during its kill is neither re-written nor counted", async () => {
    const cogmoId = await insertContainer({ dockerId: "c-raced", ttlMs: -1000, status: "running" });
    const { docker } = fakeDocker({
      containers: [{ Id: "c-raced", Created: LONG_AGO, Labels: labels() }],
      onKill: () => reapedElsewhere(cogmoId),
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(0);
    const row = await tx((trx) => store.getContainer(trx, cogmoId));
    expect(row?.status).toBe("reaped");
    expect(row?.exitedAt?.toISOString()).toBe(EARLIER);
  });

  it("TTL pass: a row a proxy DELETE moved to exited during its kill is reaped once, keeping its exit time", async () => {
    const cogmoId = await insertContainer({
      dockerId: "c-deleted",
      ttlMs: -1000,
      status: "running",
      depth: 1,
    });
    const { docker } = fakeDocker({
      containers: [{ Id: "c-deleted", Created: LONG_AGO, Labels: labels() }],
      onKill: async () => {
        await db.execute(
          sql`UPDATE containers SET status = 'exited', exited_at = ${EARLIER}::timestamptz WHERE id = ${cogmoId}`,
        );
      },
    });

    const result = await reap(docker);

    expect(result.ttlReaped).toBe(1);
    const row = await tx((trx) => store.getContainer(trx, cogmoId));
    expect(row).toMatchObject({ status: "reaped", reapedReason: "ttl_expired" });
    expect(row?.exitedAt?.toISOString()).toBe(EARLIER);
  });

  it("TTL pass: a cut-off create's late row moved to exited during its kill is reaped once, keeping its exit time", async () => {
    const cogmoId = await insertContainer({
      dockerId: "c-late",
      ttlMs: -1000,
      status: "starting",
      depth: 1,
    });
    const { docker } = fakeDocker({
      containers: [{ Id: "c-late", Created: LONG_AGO, Labels: labels() }],
      // The cut-off rollback's late-row write, `starting → exited`, commits
      // while the TTL pass kills.
      onKill: async () => {
        await db.execute(
          sql`UPDATE containers SET status = 'exited', exited_at = ${EARLIER}::timestamptz WHERE id = ${cogmoId} AND status = 'starting'`,
        );
      },
    });

    const result = await reap(docker);

    expect(result.ttlReaped).toBe(1);
    const row = await tx((trx) => store.getContainer(trx, cogmoId));
    expect(row).toMatchObject({ status: "reaped", reapedReason: "ttl_expired" });
    expect(row?.exitedAt?.toISOString()).toBe(EARLIER);
  });

  it("stale pass: a row reaped after the TTL read is not marked exited", async () => {
    const cogmoId = await insertContainer({
      dockerId: "c-gone-mid-tick",
      ttlMs: 60_000,
      status: "running",
    });
    // The cascade removed the container and marked the row before the orphan
    // pass listed the daemon, so the listing no longer has it.
    const { docker } = fakeDocker({ containers: [], onList: () => reapedElsewhere(cogmoId) });
    const result = await reap(docker);
    expect(result.staleMarked).toBe(0);
    const row = await tx((trx) => store.getContainer(trx, cogmoId));
    expect(row?.status).toBe("reaped");
    expect(row?.exitedAt?.toISOString()).toBe(EARLIER);
  });
});

describe("runReap — a row another path moved forward", () => {
  // `create()` holds a `starting` row between `createContainer` and the
  // running transition. A pass that read it as `starting` and then kills the
  // container must still land the reap when `create()` committed
  // `starting → running` in between: the container is gone either way.
  it("TTL pass: a starting row that became running during its kill is reaped", async () => {
    const cogmoId = await insertContainer({ dockerId: "c-fwd", ttlMs: -1000, status: "starting" });
    const { docker } = fakeDocker({
      containers: [{ Id: "c-fwd", Created: LONG_AGO, Labels: labels() }],
      onKill: async () => {
        await tx((trx) =>
          store.transitionContainerStatus(trx, {
            id: cogmoId,
            from: "starting",
            to: "running",
            at: NOW(),
          }),
        );
      },
    });
    const result = await reap(docker);
    expect(result.ttlReaped).toBe(1);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("reaped");
  });

  it("stale pass: a starting row that became running after the read is left for the next tick", async () => {
    const cogmoId = await insertContainer({
      dockerId: "c-fwd-stale",
      ttlMs: 60_000,
      status: "starting",
    });
    let started = false;
    const { docker } = fakeDocker({
      containers: [],
      onList: async () => {
        if (started) return;
        started = true;
        await tx((trx) =>
          store.transitionContainerStatus(trx, {
            id: cogmoId,
            from: "starting",
            to: "running",
            at: NOW(),
          }),
        );
      },
    });

    const first = await reap(docker);

    expect(first.staleMarked).toBe(0);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("running");

    const second = await reap(docker);

    expect(second.staleMarked).toBe(1);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("exited");
  });
});

describe("runReap — networks + volumes", () => {
  it("reaps expired networks", async () => {
    const net = await tx((trx) =>
      store.insertNetwork(trx, {
        dockerId: "net-old",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        labels: labels(),
        ttlExpiresAt: new Date(NOW().getTime() - 1000),
        instanceId,
      }),
    );
    const { docker, networkRemoveCalls } = fakeDocker();
    const result = await reap(docker);
    expect(result.networksReaped).toBe(1);
    expect(networkRemoveCalls).toEqual(["net-old"]);
    expect((await tx((trx) => store.getNetwork(trx, net.id)))?.status).toBe("reaped");
  });

  it("reaps expired volumes", async () => {
    const vol = await tx((trx) =>
      store.insertVolume(trx, {
        dockerId: "vol-old",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        labels: labels(),
        ttlExpiresAt: new Date(NOW().getTime() - 1000),
        instanceId,
      }),
    );
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [{ Name: "vol-old", CreatedAt: NOW().toISOString(), Labels: labels() }],
    });
    const result = await reap(docker);
    expect(result.volumesReaped).toBe(1);
    expect(volumeRemoveCalls).toEqual(["vol-old"]);
    expect((await tx((trx) => store.getVolume(trx, vol.id)))?.status).toBe("reaped");
  });

  it("skips already-reaped networks/volumes (idempotent)", async () => {
    const net = await tx((trx) =>
      store.insertNetwork(trx, {
        dockerId: "net-already-gone",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        labels: labels(),
        ttlExpiresAt: new Date(NOW().getTime() - 60_000),
        instanceId,
      }),
    );
    await tx((trx) => store.transitionNetworkStatus(trx, { id: net.id, reason: "cascade" }));
    const { docker, networkRemoveCalls } = fakeDocker();
    const result = await reap(docker);
    expect(result.networksReaped).toBe(0);
    expect(networkRemoveCalls).toEqual([]);
  });

  it("does not reap networks with future TTL", async () => {
    await tx((trx) =>
      store.insertNetwork(trx, {
        dockerId: "net-fresh",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        labels: labels(),
        ttlExpiresAt: new Date(NOW().getTime() + 60_000),
        instanceId,
      }),
    );
    const { docker } = fakeDocker();
    const result = await reap(docker);
    expect(result.networksReaped).toBe(0);
  });
});

describe("runReap — resilience", () => {
  it("survives a docker.listContainers failure (orphan pass logs and continues)", async () => {
    await insertContainer({ dockerId: "c-x", ttlMs: -1000, status: "running" });
    const result = await reap(listingDownDocker());
    // TTL pass still ran (it doesn't depend on listContainers).
    expect(result.ttlReaped).toBe(1);
    // Orphan pass got 0 (listContainers threw, dockerContainers is empty).
    expect(result.orphansReaped).toBe(0);
  });

  it("skips the stale-DB pass entirely when listContainers fails (regression canary)", async () => {
    // Disastrous failure mode if the stale pass ran on a failed listContainers:
    // an empty `dockerContainers` array is indistinguishable from "no
    // containers exist", so every live DB row would get its `dockerIdSet`
    // miss and be marked `exited`. Every running task would lose its
    // admission slot and be reported as terminal — silent data loss.
    //
    // The reaper guards this via the `dockerListOk` flag (reaper.ts:138).
    // This test asserts the guard works: with several live containers in
    // the DB and a thrown listContainers, NONE of them are marked exited
    // by the stale pass. The TTL pass is independently exercised in the
    // sibling test above.
    const aliveA = await insertContainer({
      dockerId: "c-alive-a",
      ttlMs: 60_000,
      status: "running",
    });
    const aliveB = await insertContainer({
      dockerId: "c-alive-b",
      ttlMs: 60_000,
      status: "starting",
    });
    const result = await reap(listingDownDocker());
    expect(result.staleMarked).toBe(0);
    expect((await tx((trx) => store.getContainer(trx, aliveA)))?.status).toBe("running");
    expect((await tx((trx) => store.getContainer(trx, aliveB)))?.status).toBe("starting");
  });
});

describe("runReap — a container call the daemon never answers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function expiredNetwork(): Promise<string> {
    const net = await tx((trx) =>
      store.insertNetwork(trx, {
        dockerId: "net-old",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        labels: labels(),
        ttlExpiresAt: new Date(NOW().getTime() - 1000),
        instanceId,
      }),
    );
    return net.id;
  }

  /** One tick whose `hung` call is cut off at its 30-second bound. */
  async function reapPast(hung: HungDaemonCall, docker: DockerFacade) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fakeAbortSignalTimeout();
    const ticking = reap(docker);
    await hung.reached;
    await vi.advanceTimersByTimeAsync(30_000);
    return ticking;
  }

  it("cuts the listing off at 30 seconds, skips the stale pass, and still reaps the networks", async () => {
    const live = await insertContainer({ dockerId: "c-live", ttlMs: 60_000, status: "running" });
    const net = await expiredNetwork();
    const hung = hungDaemonCall();
    const { docker, networkRemoveCalls } = fakeDocker({ hungListing: hung });

    const result = await reapPast(hung, docker);

    expect(result).toMatchObject({ staleMarked: 0, orphansReaped: 0, networksReaped: 1 });
    expect(networkRemoveCalls).toEqual(["net-old"]);
    expect((await tx((trx) => store.getContainer(trx, live)))?.status).toBe("running");
    expect((await tx((trx) => store.getNetwork(trx, net)))?.status).toBe("reaped");
  });

  it("cuts an expired container's kill off at 30 seconds, leaves its row live for the next tick, and still reaps the networks", async () => {
    const expired = await insertContainer({ dockerId: "c-exp", ttlMs: -1000, status: "running" });
    const net = await expiredNetwork();
    const hung = hungDaemonCall();
    const { docker, removeCalls } = fakeDocker({ hungKill: hung });

    const result = await reapPast(hung, docker);

    expect(result).toMatchObject({ ttlReaped: 0, networksReaped: 1 });
    expect(removeCalls).toEqual([]);
    expect((await tx((trx) => store.getContainer(trx, expired)))?.status).toBe("running");
    expect((await tx((trx) => store.getNetwork(trx, net)))?.status).toBe("reaped");
  });
});

describe("runReap — the next tick after a failure", () => {
  // The states a failed write or removal leaves a row in, fed to the next
  // tick on each side of the row's expiry.
  it.each([
    [
      "a live row over a container that is gone, before expiry",
      "running",
      "gone",
      60_000,
      { status: "exited", reapedReason: null },
    ],
    [
      "a live row over a container that is gone, after expiry",
      "running",
      "gone",
      -1_000,
      { status: "reaped", reapedReason: "ttl_expired" },
    ],
    [
      "a starting row over a container never started, before expiry",
      "starting",
      "present",
      60_000,
      { status: "starting", reapedReason: null },
    ],
    [
      "a starting row over a container never started, after expiry",
      "starting",
      "present",
      -1_000,
      { status: "reaped", reapedReason: "ttl_expired" },
    ],
    [
      "an exited row, after expiry, which the TTL pass leaves to the cascade",
      "exited",
      "gone",
      -1_000,
      { status: "exited", reapedReason: null },
    ],
    [
      "a starting row over a container that is gone, before expiry",
      "starting",
      "gone",
      60_000,
      { status: "exited", reapedReason: null },
    ],
    [
      "a starting row over a container that is gone, after expiry",
      "starting",
      "gone",
      -1_000,
      { status: "reaped", reapedReason: "ttl_expired" },
    ],
    [
      "a starting row over a container that is running, before expiry",
      "starting",
      "present",
      60_000,
      { status: "starting", reapedReason: null },
    ],
    [
      "a starting row over a container that is running, after expiry",
      "starting",
      "present",
      -1_000,
      { status: "reaped", reapedReason: "ttl_expired" },
    ],
  ] as const)("%s", async (_label, status, onDaemon, ttlMs, expected) => {
    const id = await insertContainer({ dockerId: "c-after-failure", ttlMs, status });
    const listed: DockerSideContainer[] = match(onDaemon)
      .with("present", (): DockerSideContainer[] => [
        { Id: "c-after-failure", Created: LONG_AGO, Labels: labels() },
      ])
      .with("gone", (): DockerSideContainer[] => [])
      .exhaustive();
    const { docker } = fakeDocker({ containers: listed });

    await reap(docker);

    expect(await tx((trx) => store.getContainer(trx, id))).toMatchObject(expected);
  });

  it("reaps at once a row and container whose instance reconcile closed after failing to remove it", async () => {
    // Reconcile closes the instance row even when its kill failed, so the
    // next tick sees the instance dead, whatever the container's age.
    const prior = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 97 }));
    const id = await insertContainer({
      dockerId: "c-reconcile-failed",
      ttlMs: 60_000,
      status: "running",
      instanceId: prior.id,
    });
    await tx((trx) => store.closeInstances(trx, [prior.id]));
    const { docker, killCalls } = fakeDocker({
      containers: [
        {
          Id: "c-reconcile-failed",
          Created: createdAgo(5_000),
          Labels: { ...labels(), "cogmo.instance": prior.id },
        },
      ],
    });

    const result = await reap(docker);

    expect(result.orphansReaped).toBe(1);
    expect(killCalls).toEqual(["c-reconcile-failed"]);
    expect(await tx((trx) => store.getContainer(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "dead_instance",
    });
  });

  it("removes at once a fresh rowless child whose instance reconcile closed after failing to remove it", async () => {
    // Reconcile closes the prior instance however its removals went, so the
    // child's grace window, which covers only a live instance, does not apply.
    const prior = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 95 }));
    await tx((trx) => store.closeInstances(trx, [prior.id]));
    const { docker, killCalls } = fakeDocker({
      containers: [
        {
          Id: "c-rowless-handoff",
          Created: createdAgo(5_000),
          Labels: { ...labels(), "cogmo.instance": prior.id, "cogmo.depth": "1" },
        },
      ],
    });

    const result = await reap(docker);

    expect(result.orphansReaped).toBe(1);
    expect(killCalls).toEqual(["c-rowless-handoff"]);
  });

  it("makes one transition when two orphan passes remove one dead-instance object, each counting it", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 96 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const id = await insertContainer({
      dockerId: "c-twice",
      ttlMs: 60_000,
      status: "running",
      instanceId: dead.id,
    });
    // Both passes kill before either transitions.
    const bothKilling = Promise.withResolvers<void>();
    let killing = 0;
    const { docker } = fakeDocker({
      containers: [
        { Id: "c-twice", Created: LONG_AGO, Labels: { ...labels(), "cogmo.instance": dead.id } },
      ],
      onKill: async () => {
        killing += 1;
        if (killing === 2) bothKilling.resolve();
        await bothKilling.promise;
      },
    });
    const transition = vi.spyOn(store, "transitionContainerStatus");

    const [first, second] = await Promise.all([reap(docker), reap(docker)]);

    const outcomes = await Promise.all(transition.mock.results.map((r) => r.value));
    transition.mockRestore();
    expect(outcomes).toEqual(
      expect.arrayContaining([{ kind: "transitioned" }, { kind: "stale", status: "reaped" }]),
    );
    expect(outcomes).toHaveLength(2);
    expect([first.orphansReaped, second.orphansReaped]).toEqual([1, 1]);
    expect(await tx((trx) => store.getContainer(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "dead_instance",
    });
  });
});

describe("runReap — concurrent invocation", () => {
  // Production guarantee: the `sandbox-reaper` Schedule's overlap policy
  // prevents two ticks from overlapping. The reaper itself takes no DB advisory lock
  // — its concurrency safety relies on that scheduler property.
  //
  // These tests pin the *post-interleave* contract: if two `runReap`
  // calls did somehow overlap (duplicate dispatch, manual invocation
  // alongside a tick, future scheduler swap), the terminal DB state
  // remains consistent — every targeted row lands in `reaped`, and the
  // sum of `ttlReaped` across both calls covers every container at
  // least once.
  //
  // What this suite intentionally does NOT pin: that each Docker
  // `kill` call happens exactly once, or that the totals sum to
  // exactly N. With no advisory lock around the TTL pass, both calls
  // can read the same `running` rows before either writes `reaped`, so
  // each row can be killed twice — `killAndRemoveContainer` tolerates
  // the 304/404 of an already-gone container — but the conditional
  // transition lets only one of them count it.

  it("two interleaved runReap calls reach a consistent terminal DB state", async () => {
    const dockerSide: DockerSideContainer[] = [
      { Id: "c-a", Created: LONG_AGO, Labels: labels() },
      { Id: "c-b", Created: LONG_AGO, Labels: labels() },
    ];
    const { docker, killCalls, removeCalls } = fakeDocker({ containers: dockerSide });
    const idA = await insertContainer({ dockerId: "c-a", ttlMs: -1000, status: "running" });
    const idB = await insertContainer({ dockerId: "c-b", ttlMs: -2000, status: "running" });

    const [r1, r2] = await Promise.all([reap(docker), reap(docker)]);

    // Terminal DB state is identical to a single-run terminal state: the
    // second writer's transition finds the row already `reaped` and
    // leaves it, so whichever call commits last lands the same row.
    expect((await tx((trx) => store.getContainer(trx, idA)))?.status).toBe("reaped");
    expect((await tx((trx) => store.getContainer(trx, idB)))?.status).toBe("reaped");

    // Every TTL-expired container is killed at least once. The exact
    // count may be 1 or 2 per container depending on interleave —
    // `killAndRemove` is tolerant of repeats (statusCode 304/409/404 are
    // swallowed), so we only assert coverage.
    expect(new Set(killCalls)).toEqual(new Set(["c-a", "c-b"]));
    expect(new Set(removeCalls)).toEqual(new Set(["c-a", "c-b"]));

    // Each row is counted exactly once across both calls: the second
    // writer's transition is `stale`, which does not count.
    expect(r1.ttlReaped + r2.ttlReaped).toBe(2);
  });

  it("a second runReap after the first finished sees nothing to do", async () => {
    // Sequential, not interleaved: the second call starts cleanly after
    // the first has committed its terminal `reaped` row. This is the
    // "next cron tick" scenario — the production-realistic flow given
    // the Schedule's overlap policy. Must be a complete no-op.
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c-seq", Created: LONG_AGO, Labels: labels() }],
    });
    const cogmoId = await insertContainer({
      dockerId: "c-seq",
      ttlMs: -1000,
      status: "running",
    });

    const r1 = await reap(docker);
    expect(r1.ttlReaped).toBe(1);
    expect(killCalls).toEqual(["c-seq"]);

    // Second tick. The DB row is already `reaped`, so the TTL filter
    // (status === "running" || "starting") excludes it. The orphan
    // pass sees the Docker listing still contains c-seq (our stub
    // doesn't remove it) but `getContainerByDockerId` returns the
    // reaped row, which counts as "DB row present + live instance"
    // → not an orphan. The stale-DB pass also skips it because the
    // row is no longer running. Strict no-op.
    const r2 = await reap(docker);
    expect(r2.ttlReaped).toBe(0);
    expect(r2.staleMarked).toBe(0);
    expect(r2.orphansReaped).toBe(0);
    // killCalls is cumulative across both runs; only the first touched
    // the daemon.
    expect(killCalls).toEqual(["c-seq"]);
    expect((await tx((trx) => store.getContainer(trx, cogmoId)))?.status).toBe("reaped");
  });
});

describe("runReap — network and volume transitions", () => {
  /** RFC 3339, `ms` before the fake `NOW`. */
  function rfc3339Ago(ms: number): string {
    return new Date(NOW().getTime() - ms).toISOString();
  }

  async function insertNetwork(opts: {
    dockerId: string;
    ttlMs: number;
    instanceId?: string;
  }): Promise<string> {
    const row = await tx((trx) =>
      store.insertNetwork(trx, {
        dockerId: opts.dockerId,
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 1,
        labels: labels(),
        ttlExpiresAt: new Date(NOW().getTime() + opts.ttlMs),
        instanceId: opts.instanceId ?? instanceId,
      }),
    );
    return row.id;
  }

  async function insertVolume(opts: {
    dockerId: string;
    ttlMs: number;
    instanceId?: string;
  }): Promise<string> {
    const row = await tx((trx) =>
      store.insertVolume(trx, {
        dockerId: opts.dockerId,
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 1,
        labels: labels(),
        ttlExpiresAt: new Date(NOW().getTime() + opts.ttlMs),
        instanceId: opts.instanceId ?? instanceId,
      }),
    );
    return row.id;
  }

  it("TTL pass: a network row another path reaped during the remove is stale and not counted", async () => {
    const id = await insertNetwork({ dockerId: "net-raced", ttlMs: -1000 });
    const { docker } = fakeDocker({
      onNetworkRemove: async () => {
        await db.execute(
          sql`UPDATE sandbox_objects SET status = 'reaped', reaped_reason = 'cascade' WHERE id = ${id}`,
        );
      },
    });

    const result = await reap(docker);

    expect(result.networksReaped).toBe(0);
    expect(await tx((trx) => store.getNetwork(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "cascade",
    });
  });

  it("TTL pass: a volume whose labels name another task is superseded, not removed", async () => {
    const id = await insertVolume({ dockerId: "vol-reused", ttlMs: -1000 });
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [
        {
          Name: "vol-reused",
          CreatedAt: rfc3339Ago(60_000),
          Labels: { ...labels(), "cogmo.root_task": "019d0000-0000-7000-8000-0000000000ff" },
        },
      ],
    });

    const result = await reap(docker);

    expect(volumeRemoveCalls).toEqual([]);
    expect(result.volumesReaped).toBe(0);
    expect(await tx((trx) => store.getVolume(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "superseded",
    });
  });

  it("orphan pass: removes a network labelled with a dead instance and moves its row to dead_instance", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 90 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const id = await insertNetwork({ dockerId: "net-dead", ttlMs: 60_000, instanceId: dead.id });
    const { docker, networkRemoveCalls } = fakeDocker({
      networks: [
        {
          Id: "net-dead",
          Created: rfc3339Ago(1_000),
          Labels: { ...labels(), "cogmo.instance": dead.id },
        },
      ],
    });

    await reap(docker);

    expect(networkRemoveCalls).toEqual(["net-dead"]);
    expect(await tx((trx) => store.getNetwork(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "dead_instance",
    });
  });

  it("orphan pass: removes a rowless volume of the live instance only once its re-inspected CreatedAt is past the grace window", async () => {
    // The listing is stale: `vol-fresh` was replaced under its name since, so
    // only the re-inspect's CreatedAt is inside the window.
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [
        { Name: "vol-fresh", CreatedAt: rfc3339Ago(60 * 60_000), Labels: labels() },
        { Name: "vol-old", CreatedAt: rfc3339Ago(120_000), Labels: labels() },
      ],
      reinspect: new Map([
        ["vol-fresh", { Name: "vol-fresh", CreatedAt: rfc3339Ago(119_000), Labels: labels() }],
      ]),
    });

    await reap(docker);

    expect(volumeRemoveCalls).toEqual(["vol-old"]);
  });

  it("TTL pass: a network the daemon refuses as in use stays created, uncounted, for the next tick", async () => {
    const id = await insertNetwork({ dockerId: "net-busy", ttlMs: -1000 });
    const { docker } = fakeDocker({ failNetworkRemove: new Map([["net-busy", 403]]) });

    const result = await reap(docker);

    expect(result.networksReaped).toBe(0);
    expect((await tx((trx) => store.getNetwork(trx, id)))?.status).toBe("created");
  });

  it("TTL pass: a network no network has the id of any longer is moved to gone, and nothing named its id is removed", async () => {
    const id = await insertNetwork({ dockerId: "net-vanished", ttlMs: -1000 });
    const { docker, networkRemoveCalls } = fakeDocker({
      absentNetworks: new Set(["net-vanished"]),
    });

    const result = await reap(docker);

    expect(networkRemoveCalls).toEqual([]);
    expect(result.networksReaped).toBe(0);
    expect(await tx((trx) => store.getNetwork(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "gone",
    });
  });

  it("TTL pass: a network already gone from the daemon is reaped, its 404 counting as removed", async () => {
    const id = await insertNetwork({ dockerId: "net-gone", ttlMs: -1000 });
    const { docker } = fakeDocker({ failNetworkRemove: new Map([["net-gone", 404]]) });

    const result = await reap(docker);

    expect(result.networksReaped).toBe(1);
    expect(await tx((trx) => store.getNetwork(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "ttl_expired",
    });
  });

  it("TTL and orphan passes leave a volume whose name stays busy to the next tick", async () => {
    const id = await insertVolume({ dockerId: "vol-busy", ttlMs: -1000 });
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [{ Name: "vol-busy", CreatedAt: rfc3339Ago(60 * 60_000), Labels: labels() }],
    });
    const busy = mock<VolumeNameLock>();
    busy.withName.mockResolvedValue(err({ kind: "timed_out", name: "vol-busy" }));

    const result = await reap(docker, { volumeNameLock: busy });

    expect(busy.withName).toHaveBeenCalledWith("vol-busy", { waitMs: 5_000 }, expect.any(Function));
    expect(result.volumesReaped).toBe(0);
    expect(volumeRemoveCalls).toEqual([]);
    expect((await tx((trx) => store.getVolume(trx, id)))?.status).toBe("created");
  });

  it("TTL pass: waits for a create holding the volume's name, then re-reads the row it left and removes the volume", async () => {
    const id = await insertVolume({ dockerId: "vol-adopted", ttlMs: -1000 });
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [{ Name: "vol-adopted", CreatedAt: rfc3339Ago(60_000), Labels: labels() }],
    });
    const volumeNameLock = new InMemoryVolumeNameLock();
    const created = Promise.withResolvers<void>();
    const create = volumeNameLock.withName("vol-adopted", { waitMs: 0 }, () => created.promise);

    const withName = vi.spyOn(volumeNameLock, "withName");

    const tick = reap(docker, { volumeNameLock });
    await vi.waitFor(() =>
      expect(withName).toHaveBeenCalledWith("vol-adopted", { waitMs: 5_000 }, expect.any(Function)),
    );
    expect(volumeRemoveCalls).toEqual([]);
    expect((await tx((trx) => store.getVolume(trx, id)))?.status).toBe("created");

    created.resolve();
    await create;
    const result = await tick;

    expect(volumeRemoveCalls).toEqual(["vol-adopted"]);
    expect(result.volumesReaped).toBe(1);
    expect(await tx((trx) => store.getVolume(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "ttl_expired",
    });
  });

  it("TTL pass: an expired volume of another instance is not this pass's", async () => {
    const other = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 91 }));
    const id = await insertVolume({ dockerId: "vol-other", ttlMs: -1000, instanceId: other.id });
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [
        {
          Name: "vol-other",
          CreatedAt: rfc3339Ago(60 * 60_000),
          Labels: { ...labels(), "cogmo.instance": other.id },
        },
      ],
    });

    await reap(docker);

    expect(volumeRemoveCalls).toEqual([]);
    expect((await tx((trx) => store.getVolume(trx, id)))?.status).toBe("created");
  });

  it("orphan pass: a reaped row of the same volume name is not its row", async () => {
    const old = await insertVolume({ dockerId: "compose_data", ttlMs: 60_000 });
    await tx((trx) => store.transitionVolumeStatus(trx, { id: old, reason: "removed_by_task" }));
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [{ Name: "compose_data", CreatedAt: rfc3339Ago(120_000), Labels: labels() }],
    });

    const result = await reap(docker);

    expect(volumeRemoveCalls).toEqual(["compose_data"]);
    expect(result.orphansReaped).toBe(1);
  });

  it("orphan pass: leaves a volume of the live instance that has a created row", async () => {
    await insertVolume({ dockerId: "vol-owned", ttlMs: 60_000 });
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [{ Name: "vol-owned", CreatedAt: rfc3339Ago(60 * 60_000), Labels: labels() }],
    });

    await reap(docker);

    expect(volumeRemoveCalls).toEqual([]);
  });

  it("orphan pass: a rowless network of the live instance waits out the grace window by its RFC 3339 Created", async () => {
    const { docker, networkRemoveCalls } = fakeDocker({
      networks: [
        { Id: "net-fresh", Created: rfc3339Ago(119_000), Labels: labels() },
        { Id: "net-old", Created: rfc3339Ago(120_000), Labels: labels() },
      ],
    });

    const result = await reap(docker);

    expect(networkRemoveCalls).toEqual(["net-old"]);
    expect(result.orphansReaped).toBe(1);
  });

  it("orphan pass: removes a volume of a dead instance at once and reaps its row", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 92 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const id = await insertVolume({ dockerId: "vol-dead", ttlMs: 60_000, instanceId: dead.id });
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [
        {
          Name: "vol-dead",
          CreatedAt: rfc3339Ago(1_000),
          Labels: { ...labels(), "cogmo.instance": dead.id },
        },
      ],
    });

    await reap(docker);

    expect(volumeRemoveCalls).toEqual(["vol-dead"]);
    expect(await tx((trx) => store.getVolume(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "dead_instance",
    });
  });

  it("two overlapping passes over one expired network make one transition between them", async () => {
    await insertNetwork({ dockerId: "net-twice", ttlMs: -1000 });
    const bothRemoving = Promise.withResolvers<void>();
    let removing = 0;
    const { docker } = fakeDocker({
      onNetworkRemove: async () => {
        removing += 1;
        if (removing === 2) bothRemoving.resolve();
        await bothRemoving.promise;
      },
    });

    const [first, second] = await Promise.all([reap(docker), reap(docker)]);

    expect(first.networksReaped + second.networksReaped).toBe(1);
  });

  it("orphan pass: leaves a dead instance's listed volume that the re-inspect finds replaced by an unmanaged one", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 93 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [
        {
          Name: "vol-replaced",
          CreatedAt: rfc3339Ago(60 * 60_000),
          Labels: { ...labels(), "cogmo.instance": dead.id },
        },
      ],
      reinspect: new Map([
        [
          "vol-replaced",
          { Name: "vol-replaced", CreatedAt: rfc3339Ago(60 * 60_000), Labels: null },
        ],
      ]),
    });

    await reap(docker);

    expect(volumeRemoveCalls).toEqual([]);
  });

  it("orphan pass: a network row lookup the store fails is logged, and later networks are still reaped", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 94 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const deadLabels = { ...labels(), "cogmo.instance": dead.id };
    const { docker, networkRemoveCalls } = fakeDocker({
      networks: [
        { Id: "net-lookup-fails", Created: rfc3339Ago(1_000), Labels: deadLabels },
        { Id: "net-next", Created: rfc3339Ago(1_000), Labels: deadLabels },
      ],
    });
    const lookup = vi.spyOn(store, "getNetworkByDockerId");
    lookup.mockRejectedValueOnce(Object.assign(new Error("connection lost"), { code: "57P01" }));

    try {
      await reap(docker);
    } finally {
      lookup.mockRestore();
    }

    expect(networkRemoveCalls).toEqual(["net-next"]);
  });

  it("orphan pass: a reaped network row is not its row", async () => {
    const id = await insertNetwork({ dockerId: "net-reaped-row", ttlMs: 60_000 });
    await tx((trx) => store.transitionNetworkStatus(trx, { id, reason: "removed_by_task" }));
    const { docker, networkRemoveCalls } = fakeDocker({
      networks: [{ Id: "net-reaped-row", Created: rfc3339Ago(120_000), Labels: labels() }],
    });

    await reap(docker);

    expect(networkRemoveCalls).toEqual(["net-reaped-row"]);
  });

  it("orphan pass: a listed network no longer there by its id counts 0, is not removed, and its row moves to gone", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 99 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const deadLabels = { ...labels(), "cogmo.instance": dead.id };
    const id = await insertNetwork({
      dockerId: "net-absent-row",
      ttlMs: 60_000,
      instanceId: dead.id,
    });
    const { docker, networkRemoveCalls } = fakeDocker({
      networks: [
        { Id: "net-absent-rowless", Created: rfc3339Ago(1_000), Labels: deadLabels },
        { Id: "net-absent-row", Created: rfc3339Ago(1_000), Labels: deadLabels },
      ],
      absentNetworks: new Set(["net-absent-rowless", "net-absent-row"]),
    });

    const result = await reap(docker);

    expect(result.orphansReaped).toBe(0);
    expect(networkRemoveCalls).toEqual([]);
    expect(await tx((trx) => store.getNetwork(trx, id))).toMatchObject({
      status: "reaped",
      reapedReason: "gone",
    });
  });

  it("orphan pass: a failed network listing is logged, and the volumes are still reaped", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 95 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const deadLabels = { ...labels(), "cogmo.instance": dead.id };
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [{ Name: "vol-after", CreatedAt: rfc3339Ago(1_000), Labels: deadLabels }],
    });
    vi.mocked(docker.listNetworks).mockRejectedValue(new Error("daemon down"));

    const result = await reap(docker);

    expect(volumeRemoveCalls).toEqual(["vol-after"]);
    expect(result.orphansReaped).toBe(1);
  });

  it("orphan pass: a failed volume listing is logged, and the networks are still reaped", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 96 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const deadLabels = { ...labels(), "cogmo.instance": dead.id };
    const { docker, networkRemoveCalls } = fakeDocker({
      networks: [{ Id: "net-before", Created: rfc3339Ago(1_000), Labels: deadLabels }],
    });
    vi.mocked(docker.listVolumes).mockRejectedValue(new Error("daemon down"));

    const result = await reap(docker);

    expect(networkRemoveCalls).toEqual(["net-before"]);
    expect(result.orphansReaped).toBe(1);
  });

  it("TTL pass: a failed read of the instance's network rows is logged, and its volumes are still reaped", async () => {
    const id = await insertVolume({ dockerId: "vol-expired", ttlMs: -1000 });
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [{ Name: "vol-expired", CreatedAt: rfc3339Ago(60 * 60_000), Labels: labels() }],
    });
    const read = vi.spyOn(store, "listNetworksForInstance");
    read.mockRejectedValueOnce(Object.assign(new Error("connection lost"), { code: "57P01" }));

    try {
      const result = await reap(docker);
      expect(result.volumesReaped).toBe(1);
    } finally {
      read.mockRestore();
    }

    expect(volumeRemoveCalls).toEqual(["vol-expired"]);
    expect((await tx((trx) => store.getVolume(trx, id)))?.status).toBe("reaped");
  });

  it("TTL pass: a failed read of the instance's volume rows is logged, and the orphan pass still runs", async () => {
    const dead = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 97 }));
    await tx((trx) => store.closeInstance(trx, dead.id));
    const { docker, volumeRemoveCalls } = fakeDocker({
      volumes: [
        {
          Name: "vol-dead-after",
          CreatedAt: rfc3339Ago(1_000),
          Labels: { ...labels(), "cogmo.instance": dead.id },
        },
      ],
    });
    const read = vi.spyOn(store, "listVolumesForInstance");
    read.mockRejectedValueOnce(Object.assign(new Error("connection lost"), { code: "57P01" }));

    try {
      const result = await reap(docker);
      expect(result.volumesReaped).toBe(0);
      expect(result.orphansReaped).toBe(1);
    } finally {
      read.mockRestore();
    }

    expect(volumeRemoveCalls).toEqual(["vol-dead-after"]);
  });

  it("orphan pass: judges listed networks and volumes against the instances live after their listing", async () => {
    // An instance boots (a deploy overlap) after the container pass read the
    // live set, and creates a network and a volume before they are listed.
    const networks: DockerSideNetwork[] = [];
    const volumes: DockerSideVolume[] = [];
    const { docker, networkRemoveCalls, volumeRemoveCalls } = fakeDocker({ networks, volumes });
    const listNetworks = vi.mocked(docker.listNetworks);
    listNetworks.mockImplementation(async () => {
      const booted = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 98 }));
      const bootedLabels = { ...labels(), "cogmo.instance": booted.id };
      networks.push({ Id: "net-booted", Created: rfc3339Ago(1_000), Labels: bootedLabels });
      volumes.push({ Name: "vol-booted", CreatedAt: rfc3339Ago(1_000), Labels: bootedLabels });
      return networks;
    });

    await reap(docker);

    expect(networkRemoveCalls).toEqual([]);
    expect(volumeRemoveCalls).toEqual([]);
  });

  it("orphan pass: a volume listing whose Volumes is null lists none, and the tick finishes", async () => {
    const { docker } = fakeDocker();
    vi.mocked(docker.listVolumes).mockResolvedValue({ Volumes: null });

    const result = await reap(docker);

    expect(result.orphansReaped).toBe(0);
  });
});

describe("runReap — egress sockets", () => {
  afterEach(async () => {
    await rm(join(socketDir, "egress"), { recursive: true, force: true });
  });

  it("removes a closed instance's directory and leaves a live one's and an unknown one's", async () => {
    const closed = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    await tx((trx) => store.closeInstance(trx, closed.id));
    const unknown = "019d0000-0000-7000-8000-00000000dead";
    for (const id of [closed.id, instanceId, unknown]) {
      await mkdir(egressInstanceDir(socketDir, id), { recursive: true });
      await writeFile(join(egressInstanceDir(socketDir, id), "task"), "");
    }

    await reap(fakeDocker().docker);

    expect((await listEgressSocketInstances(socketDir)).sort()).toEqual(
      [instanceId, unknown].sort(),
    );
  });

  // Root passes the mode that keeps the file from being removed.
  it.skipIf(process.getuid?.() === 0)(
    "goes on to the next instance when one's directory cannot be removed",
    async () => {
      const [stuck, removable] = await Promise.all(
        [2, 3].map((pid) => tx((trx) => insertSandboxInstance(trx, { host: "h", pid }))),
      ).then((rows) => rows.map(({ id }) => id).sort());
      for (const id of [stuck, removable].map((id) => expectDefined(id, "an instance"))) {
        await tx((trx) => store.closeInstance(trx, id));
        await mkdir(egressInstanceDir(socketDir, id), { recursive: true });
        await writeFile(join(egressInstanceDir(socketDir, id), "task"), "");
      }
      const kept = egressInstanceDir(socketDir, expectDefined(stuck, "an instance"));
      await chmod(kept, 0o500);
      try {
        await reap(fakeDocker().docker);

        expect(await listEgressSocketInstances(socketDir)).toEqual([stuck]);
      } finally {
        await chmod(kept, 0o700);
      }
    },
  );

  it("finishes the tick when the directory cannot be read", async () => {
    await writeFile(join(socketDir, "egress"), "not a directory");

    expect(await reap(fakeDocker().docker)).toMatchObject({ orphansReaped: 0 });
  });
});

describe("sandbox-reaper", () => {
  it("is a cron alone, every minute", () => {
    expect(sandboxReaperFunction).toMatchObject({
      id: "sandbox-reaper",
      workflowType: "sandboxReaperWorkflow",
      trigger: null,
      lane: null,
      cron: { schedule: "* * * * *", paused: false },
    });
  });

  it("does nothing where no sandbox daemon is configured", async () => {
    expect(await createSandboxReaperActivities(null).reapSandbox()).toEqual({ kind: "no_sandbox" });
  });

  it("runs one reap as its activity", async () => {
    const { docker, killCalls } = fakeDocker({
      containers: [{ Id: "c1", Created: LONG_AGO, Labels: labels() }],
    });
    await insertContainer({ dockerId: "c1", ttlMs: -1000, status: "running" });
    const { reapSandbox } = createSandboxReaperActivities({
      docker,
      store,
      runInTx: tx,
      instanceId,
      volumeNameLock: new InMemoryVolumeNameLock(),
      socketDir,
      now: NOW,
    });

    expect(await reapSandbox()).toMatchObject({ kind: "reaped", ttlReaped: 1 });
    expect(killCalls).toEqual(["c1"]);
  });
});
