import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import { assertKind, expectDefined } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import { insertOrSupersedeVolume } from "./insert-or-supersede-volume.js";
import type { VolumeRecord } from "./proxy/index.js";
import { DrizzleSandboxStore, type SandboxStore } from "./store/index.js";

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
      dockerId: `task-container-${taskId}-${dockerId}-${instanceId}`,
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
    labels: { "cogmo.managed": "true" },
    ttlExpiresAt: TTL,
    instanceId,
  };
}

/** The labels a 201 carries for a volume of `record`'s task and instance. */
function labelsOf(record: Pick<VolumeRecord, "rootTaskId" | "instanceId">): Record<string, string> {
  return { "cogmo.root_task": record.rootTaskId, "cogmo.instance": record.instanceId };
}

function rowsNamed(dockerId: string) {
  return tx(async (trx) =>
    (await store.listVolumesForTask(trx, TASK_ID))
      .concat(await store.listVolumesForTask(trx, OTHER_TASK_ID))
      .filter((row) => row.dockerId === dockerId),
  );
}

describe("insertOrSupersedeVolume", () => {
  it("inserts a row for a name with no live row", async () => {
    const volume = await recordOf(await newInstance(), "v", TASK_ID);

    const outcome = await insertOrSupersedeVolume(
      { store, runInTx: tx },
      { volume, answered: labelsOf(volume) },
    );

    expect(outcome._unsafeUnwrap()).toMatchObject({
      kind: "inserted",
      row: { dockerId: "v", status: "created", rootTaskId: TASK_ID },
    });
    expect(await rowsNamed("v")).toHaveLength(1);
  });

  it("returns the task's own live row of the name on this instance, writing nothing", async () => {
    const volume = await recordOf(await newInstance(), "v", TASK_ID);
    const first = await insertOrSupersedeVolume(
      { store, runInTx: tx },
      { volume, answered: labelsOf(volume) },
    );

    const again = await insertOrSupersedeVolume(
      { store, runInTx: tx },
      { volume, answered: labelsOf(volume) },
    );

    const inserted = first._unsafeUnwrap();
    assertKind(inserted, "inserted");
    expect(again._unsafeUnwrap()).toEqual({ kind: "existing", row: inserted.row });
    expect(await rowsNamed("v")).toHaveLength(1);
  });

  it.each([
    ["another task", OTHER_TASK_ID, false],
    ["this task on another instance", TASK_ID, true],
  ])(
    "supersedes %s's live row of the name and inserts the task's",
    async (_l, taskId, sameTask) => {
      const previous = await recordOf(await newInstance(), "v", taskId);
      const old = await tx((trx) => store.insertVolume(trx, previous));
      const volume = await recordOf(await newInstance(), "v", TASK_ID);
      expect(old.rootTaskId === volume.rootTaskId).toBe(sameTask);

      const outcome = await insertOrSupersedeVolume(
        { store, runInTx: tx },
        { volume, answered: labelsOf(volume) },
      );

      const superseded = outcome._unsafeUnwrap();
      assertKind(superseded, "superseded");
      const { row } = superseded;
      expect(row.id).not.toBe(old.id);
      expect(await tx((trx) => store.getVolume(trx, old.id))).toMatchObject({
        status: "reaped",
        reapedReason: "superseded",
      });
      const live = (await rowsNamed("v")).filter((r) => r.status === "created");
      expect(live.map((r) => r.id)).toEqual([row.id]);
    },
  );

  it.each([
    ["no cogmo.root_task", (v: VolumeRecord) => ({ "cogmo.instance": v.instanceId })],
    [
      "another task's cogmo.root_task",
      (v: VolumeRecord) => ({ "cogmo.root_task": OTHER_TASK_ID, "cogmo.instance": v.instanceId }),
    ],
  ])("is foreign for a 201 with %s, writing nothing", async (_l, answered) => {
    const volume = await recordOf(await newInstance(), "v", TASK_ID);

    const outcome = await insertOrSupersedeVolume(
      { store, runInTx: tx },
      { volume, answered: answered(volume) },
    );

    expect(outcome._unsafeUnwrap()).toEqual({ kind: "foreign" });
    expect(await rowsNamed("v")).toEqual([]);
  });

  it("is other_instance for a 201 labelled with the task and another instance, writing nothing", async () => {
    const volume = await recordOf(await newInstance(), "v", TASK_ID);

    const outcome = await insertOrSupersedeVolume(
      { store, runInTx: tx },
      { volume, answered: { ...labelsOf(volume), "cogmo.instance": "previous" } },
    );

    expect(outcome._unsafeUnwrap()).toEqual({ kind: "other_instance" });
    expect(await rowsNamed("v")).toEqual([]);
  });

  it("is store_failed when the store fails, writing nothing", async () => {
    const volume = await recordOf(await newInstance(), "v", TASK_ID);
    const cause = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    const failing: Transactor = () => Promise.reject(cause);

    const outcome = await insertOrSupersedeVolume(
      { store, runInTx: failing },
      { volume, answered: labelsOf(volume) },
    );

    expect(outcome._unsafeUnwrapErr()).toEqual({ kind: "store_failed", cause });
  });

  it("rethrows a failure that is not the store's", async () => {
    const volume = await recordOf(await newInstance(), "v", TASK_ID);
    const bug = new TypeError("not a store failure");
    const misuse: Transactor = () => Promise.reject(bug);

    await expect(
      insertOrSupersedeVolume({ store, runInTx: misuse }, { volume, answered: labelsOf(volume) }),
    ).rejects.toBe(bug);
  });

  it("throws when the row it locked is no longer created, inserting nothing", async () => {
    const volume = await recordOf(await newInstance(), "v", TASK_ID);
    const other = await recordOf(await newInstance(), "v", OTHER_TASK_ID);
    const live = await tx((trx) => store.insertVolume(trx, other));
    const stale = mock<SandboxStore>();
    stale.insertOrRecoverVolume.mockResolvedValue({ kind: "recovered", row: live });
    stale.transitionVolumeStatus.mockResolvedValue({ kind: "stale", status: "reaped" });

    await expect(
      insertOrSupersedeVolume(
        { store: stale, runInTx: tx },
        { volume, answered: labelsOf(volume) },
      ),
    ).rejects.toThrow(/left created under its own lock/);
    expect(stale.insertVolume).not.toHaveBeenCalled();
    expect(expectDefined(await tx((trx) => store.getVolume(trx, live.id)), "row").status).toBe(
      "created",
    );
  });
});
