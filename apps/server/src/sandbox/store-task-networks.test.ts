import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import type { DockerFacade, DockerNetwork } from "./docker-facade.js";
import type { NetworkRecord } from "./proxy/index.js";
import { DrizzleSandboxStore } from "./store/index.js";
import { storeTaskNetworks } from "./store-task-networks.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../logger.js", () => ({ logger: { child: () => log } }));

const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const OTHER_TASK_ID = "019d0000-0000-7000-8000-000000000002";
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

function stubDocker(): { docker: DockerFacade; network: ReturnType<typeof mock<DockerNetwork>> } {
  const network = mock<DockerNetwork>();
  network.remove.mockResolvedValue(undefined);
  const docker = mock<DockerFacade>();
  docker.getNetwork.mockReturnValue(network);
  return { docker, network };
}

const NO_CUT_OFF = new AbortController().signal;

/** A record of `dockerId` under a fresh depth-0 row of `taskId`, on `instanceId`. */
async function recordOf(
  instanceId: string,
  dockerId: string,
  taskId = TASK_ID,
): Promise<NetworkRecord> {
  const parent = await tx((trx) =>
    store.insertContainer(trx, {
      dockerId: `task-container-${dockerId}`,
      parentId: null,
      rootTaskId: taskId,
      depth: 0,
      image: "devbase",
      runtime: "runc",
      labels: {},
      resourceLimits: { cpus: 1, memory_bytes: 1024 ** 3, pids: 64 },
      ttlExpiresAt: TTL,
      instanceId,
    }),
  );
  return {
    dockerId,
    parentId: parent.id,
    rootTaskId: taskId,
    depth: 1,
    labels: { "cogmo.managed": "true", "cogmo.root_task": taskId },
    ttlExpiresAt: TTL,
    instanceId,
  };
}

async function newInstance(): Promise<string> {
  const instance = await tx((trx) => store.insertInstance(trx, { host: "h", pid: 1 }));
  return instance.id;
}

describe("storeTaskNetworks", () => {
  it("records a network's row in created with its lineage and labels", async () => {
    const { docker } = stubDocker();
    const networks = storeTaskNetworks({ store, runInTx: tx, docker });
    const record = await recordOf(await newInstance(), "net-a");

    expectOk(await networks.record(record, NO_CUT_OFF));

    const row = expectDefined(
      await tx((trx) => store.getNetworkByDockerId(trx, "net-a")),
      "the network row",
    );
    expect(row).toMatchObject({ ...record, status: "created", reapedReason: null });
  });

  it("lists only the task's created rows of this instance", async () => {
    const { docker } = stubDocker();
    const networks = storeTaskNetworks({ store, runInTx: tx, docker });
    const instanceId = await newInstance();
    const otherInstance = await newInstance();
    const own = await recordOf(instanceId, "own");
    const reaped = await recordOf(instanceId, "reaped");
    await Promise.all(
      [
        own,
        reaped,
        await recordOf(otherInstance, "other-instance"),
        await recordOf(instanceId, "other-task", OTHER_TASK_ID),
      ].map((r) => tx((trx) => store.insertNetwork(trx, r))),
    );
    const reapedRow = expectDefined(
      await tx((trx) => store.getNetworkByDockerId(trx, "reaped")),
      "reaped row",
    );
    await tx((trx) =>
      store.transitionNetworkStatus(trx, { id: reapedRow.id, reason: "removed_by_task" }),
    );

    const listed = expectOk(await networks.forTask(TASK_ID, instanceId));

    expect(listed.map((r) => r.dockerId)).toEqual(["own"]);
  });

  it.each(["removed_by_task", "gone"] as const)(
    "moves a row to reaped (%s), and leaves one another path reaped first",
    async (cause) => {
      const { docker } = stubDocker();
      const networks = storeTaskNetworks({ store, runInTx: tx, docker });
      const record = await recordOf(await newInstance(), "net-b");
      const inserted = await tx((trx) => store.insertNetwork(trx, record));

      expectOk(await networks.reaped(inserted, cause));
      expectOk(await networks.reaped(inserted, "gone"));

      const row = expectDefined(await tx((trx) => store.getNetwork(trx, inserted.id)), "row");
      expect(row).toMatchObject({ status: "reaped", reapedReason: cause });
    },
  );

  it("removes the network once when its insert fails, answering record_failed", async () => {
    const { docker, network } = stubDocker();
    const failing: Transactor = async () => {
      throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    };
    const networks = storeTaskNetworks({ store, runInTx: failing, docker });

    const recorded = await networks.record(
      await recordOf(await newInstance(), "net-c"),
      NO_CUT_OFF,
    );

    expect(recorded._unsafeUnwrapErr()).toEqual({ kind: "record_failed" });
    await vi.waitFor(() => expect(network.remove).toHaveBeenCalledTimes(1));
    expect(docker.getNetwork).toHaveBeenCalledWith("net-c");
  });

  it("removes the network of a create cut off before its insert, inserting nothing", async () => {
    const { docker, network } = stubDocker();
    const networks = storeTaskNetworks({ store, runInTx: tx, docker });
    const cutOff = new AbortController();
    cutOff.abort(new Error("deadline"));

    const recorded = await networks.record(
      await recordOf(await newInstance(), "net-d"),
      cutOff.signal,
    );

    expect(recorded._unsafeUnwrapErr()).toEqual({ kind: "cut_off" });
    await vi.waitFor(() => expect(network.remove).toHaveBeenCalledTimes(1));
    expect(await tx((trx) => store.getNetworkByDockerId(trx, "net-d"))).toBeUndefined();
  });

  it("answers record_failed when the removal of a rowless network is refused, logging it", async () => {
    const { docker, network } = stubDocker();
    network.remove.mockRejectedValue(Object.assign(new Error("boom"), { statusCode: 500 }));
    const failing: Transactor = async () => {
      throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    };
    const networks = storeTaskNetworks({ store, runInTx: failing, docker });

    const recorded = await networks.record(
      await recordOf(await newInstance(), "net-e"),
      NO_CUT_OFF,
    );

    expect(recorded._unsafeUnwrapErr()).toEqual({ kind: "record_failed" });
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ dockerId: "net-e", statusCode: 500 }),
        expect.stringContaining("orphan pass"),
      ),
    );
  });

  it("answers store_failed for a failed read or transition", async () => {
    const { docker } = stubDocker();
    const failing: Transactor = async () => {
      throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    };
    const networks = storeTaskNetworks({ store, runInTx: failing, docker });

    const read = await networks.forTask(TASK_ID, "x");
    const written = await networks.reaped(
      { id: "019d0000-0000-7000-8000-000000000003", dockerId: "x" },
      "gone",
    );

    expect(read._unsafeUnwrapErr().kind).toBe("store_failed");
    expect(written._unsafeUnwrapErr().kind).toBe("store_failed");
  });
});
