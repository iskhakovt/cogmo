import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import type { DockerFacade, DockerVolume } from "./docker-facade.js";
import type { VolumeRecord } from "./proxy/index.js";
import { DrizzleSandboxStore } from "./store/index.js";
import { storeTaskVolumes } from "./store-task-volumes.js";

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

async function newInstance(): Promise<string> {
  return (await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }))).id;
}

/** A record of `dockerId` under a fresh depth-0 row of `taskId`, on `instanceId`. */
async function recordOf(
  instanceId: string,
  dockerId: string,
  taskId: string,
): Promise<VolumeRecord> {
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

function labelsOf(record: VolumeRecord): Record<string, string> {
  return { "cogmo.root_task": record.rootTaskId, "cogmo.instance": record.instanceId };
}

const connectionReset: Transactor = async () => {
  throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
};

describe("storeTaskVolumes", () => {
  it("records a volume's row in created with its lineage and labels", async () => {
    const volumes = storeTaskVolumes({ store, runInTx: tx, docker: mock<DockerFacade>() });
    const record = await recordOf(await newInstance(), "vol-a", TASK_ID);

    const recorded = expectOk(await volumes.record(record, labelsOf(record)));

    const row = expectDefined(
      await tx((trx) => store.getVolumeByDockerId(trx, "vol-a")),
      "the volume row",
    );
    expect(row).toMatchObject({ ...record, status: "created", reapedReason: null });
    expect(recorded).toEqual({
      id: row.id,
      dockerId: "vol-a",
      rootTaskId: TASK_ID,
      instanceId: record.instanceId,
    });
  });

  it("records the task's own existing volume as done, adding no row", async () => {
    const volumes = storeTaskVolumes({ store, runInTx: tx, docker: mock<DockerFacade>() });
    const record = await recordOf(await newInstance(), "vol-a", TASK_ID);
    const first = expectOk(await volumes.record(record, labelsOf(record)));

    const again = expectOk(await volumes.record(record, labelsOf(record)));

    expect(await tx((trx) => store.listVolumesForTask(trx, TASK_ID))).toHaveLength(1);
    expect(again).toEqual(first);
  });

  it.each([
    ["foreign", (r: VolumeRecord) => ({ "cogmo.instance": r.instanceId })],
    [
      "other_instance",
      (r: VolumeRecord) => ({ "cogmo.root_task": r.rootTaskId, "cogmo.instance": "previous" }),
    ],
  ] as const)(
    "answers %s for a 201 not labelled for the task here, writing nothing",
    async (kind, answered) => {
      const volumes = storeTaskVolumes({ store, runInTx: tx, docker: mock<DockerFacade>() });
      const record = await recordOf(await newInstance(), "vol-b", TASK_ID);

      const recorded = await volumes.record(record, answered(record));

      expect(recorded._unsafeUnwrapErr()).toEqual({ kind });
      expect(await tx((trx) => store.getVolumeByDockerId(trx, "vol-b"))).toBeUndefined();
    },
  );

  it("answers record_failed when the store fails the insert", async () => {
    const volumes = storeTaskVolumes({
      store,
      runInTx: connectionReset,
      docker: mock<DockerFacade>(),
    });
    const record = await recordOf(await newInstance(), "vol-c", TASK_ID);

    const recorded = await volumes.record(record, labelsOf(record));

    expect(recorded._unsafeUnwrapErr()).toEqual({ kind: "record_failed" });
  });

  it("rejects with an insert's throw that is not the store's, as a bug", async () => {
    const bug = new TypeError("a bug in the query");
    const volumes = storeTaskVolumes({
      store,
      runInTx: async () => {
        throw bug;
      },
      docker: mock<DockerFacade>(),
    });
    const record = await recordOf(await newInstance(), "vol-c", TASK_ID);

    await expect(volumes.record(record, labelsOf(record))).rejects.toBe(bug);
  });

  it("lists only the task's created rows of this instance", async () => {
    const volumes = storeTaskVolumes({ store, runInTx: tx, docker: mock<DockerFacade>() });
    const instanceId = await newInstance();
    const otherInstance = await newInstance();
    const inserted = await Promise.all(
      [
        await recordOf(instanceId, "own", TASK_ID),
        await recordOf(instanceId, "reaped", TASK_ID),
        await recordOf(otherInstance, "other-instance", TASK_ID),
        await recordOf(instanceId, "other-task", OTHER_TASK_ID),
      ].map((r) => tx((trx) => store.insertVolume(trx, r))),
    );
    const reaped = expectDefined(inserted[1], "reaped row");
    await tx((trx) =>
      store.transitionVolumeStatus(trx, { id: reaped.id, reason: "removed_by_task" }),
    );

    const listed = expectOk(await volumes.forTask(TASK_ID, instanceId));

    const own = expectDefined(inserted[0], "own row");
    expect(listed).toEqual([{ id: own.id, dockerId: "own", rootTaskId: TASK_ID, instanceId }]);
  });

  it.each(["removed_by_task", "gone"] as const)(
    "moves a row to reaped (%s), and leaves one another path reaped first",
    async (cause) => {
      const volumes = storeTaskVolumes({ store, runInTx: tx, docker: mock<DockerFacade>() });
      const record = await recordOf(await newInstance(), "vol-f", TASK_ID);
      const inserted = await tx((trx) => store.insertVolume(trx, record));

      expectOk(await volumes.reaped(inserted, cause));
      expectOk(await volumes.reaped(inserted, "gone"));

      const row = expectDefined(await tx((trx) => store.getVolume(trx, inserted.id)), "row");
      expect(row).toMatchObject({ status: "reaped", reapedReason: cause });
    },
  );

  it("answers store_failed for a failed read or transition", async () => {
    const volumes = storeTaskVolumes({
      store,
      runInTx: connectionReset,
      docker: mock<DockerFacade>(),
    });

    const read = await volumes.forTask(TASK_ID, "x");
    const written = await volumes.reaped(
      {
        id: "019d0000-0000-7000-8000-000000000003",
        dockerId: "x",
        rootTaskId: TASK_ID,
        instanceId: "x",
      },
      "gone",
    );

    expect(read._unsafeUnwrapErr().kind).toBe("store_failed");
    expect(written._unsafeUnwrapErr().kind).toBe("store_failed");
  });

  describe("discard", () => {
    function daemonError(statusCode: number): Error {
      return Object.assign(new Error(`daemon ${statusCode}`), { statusCode });
    }

    /** A daemon whose volume inspects with `labels`, or as `inspect` rejects, and removes as `remove` does. */
    function withDaemon(opts: {
      labels: Record<string, string>;
      inspect?: () => Promise<never>;
      remove?: () => Promise<unknown>;
    }) {
      const volume = mock<DockerVolume>();
      volume.inspect.mockImplementation(
        opts.inspect ?? (async () => ({ Name: "vol-z", Labels: opts.labels })),
      );
      volume.remove.mockImplementation(opts.remove ?? (async () => undefined));
      const docker = mock<DockerFacade>();
      docker.getVolume.mockReturnValue(volume);
      return { volumes: storeTaskVolumes({ store, runInTx: tx, docker }), volume };
    }

    it("removes the volume and reaps a row its insert committed though the record failed", async () => {
      const record = await recordOf(await newInstance(), "vol-z", TASK_ID);
      const committed = await tx((trx) => store.insertVolume(trx, record));
      const { volumes, volume } = withDaemon({ labels: labelsOf(record) });

      await volumes.discard({ name: "vol-z" }, record);

      expect(volume.remove).toHaveBeenCalled();
      expect(await tx((trx) => store.getVolume(trx, committed.id))).toMatchObject({
        status: "reaped",
        reapedReason: "gone",
      });
    });

    it("keeps a volume labelled for another task, supersedes the task's row, and logs it", async () => {
      const record = await recordOf(await newInstance(), "vol-z", TASK_ID);
      const committed = await tx((trx) => store.insertVolume(trx, record));
      const { volumes, volume } = withDaemon({
        labels: { ...labelsOf(record), "cogmo.root_task": OTHER_TASK_ID },
      });

      await volumes.discard({ name: "vol-z" }, record);

      expect(volume.remove).not.toHaveBeenCalled();
      expect(await tx((trx) => store.getVolume(trx, committed.id))).toMatchObject({
        status: "reaped",
        reapedReason: "superseded",
      });
      expect(log.warn).toHaveBeenCalledWith(
        { dockerId: "vol-z" },
        expect.stringContaining("not the task's"),
      );
    });

    it.each([
      [409, "in use"],
      [500, "discarding an unnamed create's volume failed"],
    ])("keeps the volume and its row on a remove %s, logged", async (status, logged) => {
      const record = await recordOf(await newInstance(), "vol-z", TASK_ID);
      const committed = await tx((trx) => store.insertVolume(trx, record));
      const { volumes } = withDaemon({
        labels: labelsOf(record),
        remove: async () => {
          throw daemonError(status);
        },
      });

      await volumes.discard({ name: "vol-z" }, record);

      expect(await tx((trx) => store.getVolume(trx, committed.id))).toMatchObject({
        status: "created",
      });
      expect(log.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(logged));
    });
  });
});
