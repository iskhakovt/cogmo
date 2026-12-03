import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import { expectDefined, expectOk, resolvesWithin } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import type { DockerFacade, ListedNetwork } from "./docker-facade.js";
import type { TaskNetworkRow } from "./proxy/index.js";
import { reconcileTaskNetworks } from "./reconcile-task-networks.js";
import { DrizzleSandboxStore } from "./store/index.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../logger.js", () => ({ logger: { child: () => log } }));

const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const TTL = new Date("2026-12-01T00:00:00.000Z");

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleSandboxStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const NO_SIGNAL = new AbortController().signal;

/** `created` rows of the task for `dockerIds`, under one depth-0 row. */
async function rowsOf(dockerIds: ReadonlyArray<string>): Promise<TaskNetworkRow[]> {
  const instance = await tx((trx) => store.insertInstance(trx, { host: "h", pid: 1 }));
  const parent = await tx((trx) =>
    store.insertContainer(trx, {
      dockerId: "task-container",
      parentId: null,
      rootTaskId: TASK_ID,
      depth: 0,
      image: "devbase",
      runtime: "runc",
      labels: {},
      resourceLimits: { cpus: 1, memory_bytes: 1024 ** 3, pids: 64 },
      ttlExpiresAt: TTL,
      instanceId: instance.id,
    }),
  );
  const rows: TaskNetworkRow[] = [];
  for (const dockerId of dockerIds) {
    const row = await tx((trx) =>
      store.insertNetwork(trx, {
        dockerId,
        parentId: parent.id,
        rootTaskId: TASK_ID,
        depth: 1,
        labels: {},
        ttlExpiresAt: TTL,
        instanceId: instance.id,
      }),
    );
    rows.push({ id: row.id, dockerId: row.dockerId });
  }
  return rows;
}

function daemonListing(ids: ReadonlyArray<string>): DockerFacade {
  const docker = mock<DockerFacade>();
  docker.listNetworks.mockResolvedValue(
    ids.map((Id): ListedNetwork => ({ Id, Created: "", Labels: {} })),
  );
  return docker;
}

async function statusOf(network: TaskNetworkRow): Promise<unknown> {
  const row = expectDefined(
    await tx((trx) => store.getNetwork(trx, network.id)),
    `the row of ${network.dockerId}`,
  );
  return { status: row.status, reapedReason: row.reapedReason };
}

describe("reconcileTaskNetworks", () => {
  it("keeps the rows the daemon lists by exact id and moves the rest to gone", async () => {
    const rows = await rowsOf(["aaaa1", "bbbb1", "cccc1"]);
    // `cccc` is what the daemon's prefix filter could match, not the row's id.
    const docker = daemonListing(["aaaa1", "cccc"]);

    const kept = expectOk(
      await reconcileTaskNetworks(
        { store, runInTx: tx, docker },
        { networks: rows, signal: NO_SIGNAL },
      ),
    );

    expect(kept.map((row) => row.dockerId)).toEqual(["aaaa1"]);
    expect(docker.listNetworks).toHaveBeenCalledWith(
      expect.objectContaining({ filters: { id: ["aaaa1", "bbbb1", "cccc1"] } }),
    );
    const [a, b, c] = rows.map((row) => statusOf(row));
    expect(await a).toEqual({ status: "created", reapedReason: null });
    expect(await b).toEqual({ status: "reaped", reapedReason: "gone" });
    expect(await c).toEqual({ status: "reaped", reapedReason: "gone" });
  });

  it("counts every row, writing nothing, when the listing fails", async () => {
    const rows = await rowsOf(["aaaa1", "bbbb1"]);
    const docker = mock<DockerFacade>();
    docker.listNetworks.mockRejectedValue(Object.assign(new Error("boom"), { statusCode: 500 }));

    const kept = expectOk(
      await reconcileTaskNetworks(
        { store, runInTx: tx, docker },
        { networks: rows, signal: NO_SIGNAL },
      ),
    );

    expect(kept).toEqual(rows);
    expect(await statusOf(expectDefined(rows[1], "bbbb1"))).toEqual({
      status: "created",
      reapedReason: null,
    });
  });

  it("counts every row when the task's signal cuts the listing off", async () => {
    const rows = await rowsOf(["aaaa1"]);
    const docker = mock<DockerFacade>();
    docker.listNetworks.mockImplementation(
      (opts) =>
        new Promise((_, reject) => {
          const signal = opts?.abortSignal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const task = new AbortController();

    const reconciling = reconcileTaskNetworks(
      { store, runInTx: tx, docker },
      { networks: rows, signal: task.signal },
    );
    task.abort(new Error("torn down"));

    expect(expectOk(await resolvesWithin(reconciling, 1_000, "the reconcile"))).toEqual(rows);
  });

  it("is store_failed when a gone write fails", async () => {
    const rows = await rowsOf(["aaaa1"]);
    const failing: Transactor = () =>
      Promise.reject(Object.assign(new Error("connection reset"), { code: "ECONNRESET" }));

    const reconciled = await reconcileTaskNetworks(
      { store, runInTx: failing, docker: daemonListing([]) },
      { networks: rows, signal: NO_SIGNAL },
    );

    expect(reconciled._unsafeUnwrapErr().kind).toBe("store_failed");
  });

  it("rejects with a write's throw that is not the store's, as a bug", async () => {
    const rows = await rowsOf(["aaaa1"]);
    const bug = new TypeError("a bug in the transition");
    const throwing: Transactor = () => Promise.reject(bug);

    await expect(
      reconcileTaskNetworks(
        { store, runInTx: throwing, docker: daemonListing([]) },
        { networks: rows, signal: NO_SIGNAL },
      ),
    ).rejects.toBe(bug);
  });

  it("logs a row gone only when this call moved it", async () => {
    const rows = await rowsOf(["aaaa1"]);
    const row = expectDefined(rows[0], "the row");
    await tx((trx) =>
      store.transitionNetworkStatus(trx, { id: row.id, reason: "removed_by_task" }),
    );

    const kept = expectOk(
      await reconcileTaskNetworks(
        { store, runInTx: tx, docker: daemonListing([]) },
        { networks: rows, signal: NO_SIGNAL },
      ),
    );

    expect(kept).toEqual([]);
    expect(log.info).not.toHaveBeenCalled();
    expect(await statusOf(row)).toEqual({ status: "reaped", reapedReason: "removed_by_task" });
  });

  it("logs a failed listing with the daemon's status", async () => {
    const rows = await rowsOf(["aaaa1"]);
    const docker = mock<DockerFacade>();
    docker.listNetworks.mockRejectedValue(Object.assign(new Error("boom"), { statusCode: 500 }));

    await reconcileTaskNetworks(
      { store, runInTx: tx, docker },
      { networks: rows, signal: NO_SIGNAL },
    );

    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 500 }),
      "network reconcile listing failed; counting every row",
    );
  });
});
