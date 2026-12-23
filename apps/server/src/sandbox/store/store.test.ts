import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { constraintNameOf, findPgErrorByCode } from "../../db/pg-errors.js";
import { DrizzleServeStore } from "../../serve/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import type { ContainerLabels, ResourceLimits } from "../types.js";
import { DrizzleSandboxStore } from "./index.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleSandboxStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleSandboxStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const RESOURCE_LIMITS: ResourceLimits = {
  cpus: 2,
  memory_bytes: 2 * 1024 * 1024 * 1024,
  pids: 256,
};

const TASK_ID = "019d0000-0000-7000-8000-000000000001";

function labels(extra: Partial<ContainerLabels> = {}): ContainerLabels {
  return {
    "cogmo.managed": "true",
    "cogmo.instance": "instance-placeholder",
    "cogmo.root_task": TASK_ID,
    "cogmo.parent": "",
    "cogmo.depth": "0",
    ...extra,
  };
}

async function seedInstance(): Promise<string> {
  return (await tx((trx) => insertSandboxInstance(trx, { host: "test-host", pid: 42 }))).id;
}

async function insertTaskContainer(opts: {
  instanceId: string;
  rootTaskId?: string;
  dockerId?: string;
  parentId?: string | null;
  depth?: number;
}): Promise<string> {
  const row = await tx((trx) =>
    store.insertContainer(trx, {
      dockerId: opts.dockerId ?? `docker-${Math.random().toString(36).slice(2)}`,
      parentId: opts.parentId ?? null,
      rootTaskId: opts.rootTaskId ?? TASK_ID,
      depth: opts.depth ?? 0,
      image: "cogmo/devbase:test",
      runtime: "sysbox-runc",
      labels: labels(),
      resourceLimits: RESOURCE_LIMITS,
      ttlExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      instanceId: opts.instanceId,
    }),
  );
  return row.id;
}

/** The constraint `statement` violated, asserting it was rejected with SQLSTATE `code`. */
async function violatedConstraint(statement: Promise<unknown>, code: string): Promise<string> {
  const error = await statement.then(
    () => null,
    (e: unknown) => e,
  );
  return constraintNameOf(expectDefined(findPgErrorByCode(error, [code]), `pg error ${code}`));
}

describe("DrizzleSandboxStore", () => {
  describe("instances", () => {
    it("closeInstance keeps a stopped_at another path already set", async () => {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      await tx((trx) => store.closeInstance(trx, inst.id));
      const first = (await tx((trx) => store.getInstance(trx, inst.id)))?.stoppedAt;
      expect(first).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await tx((trx) => store.closeInstance(trx, inst.id));
      const second = (await tx((trx) => store.getInstance(trx, inst.id)))?.stoppedAt;
      expect(second?.toISOString()).toBe(first?.toISOString());
    });

    it("closeInstances closes only the listed open instances", async () => {
      const a = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const b = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
      const c = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 3 }));
      await tx((trx) => store.closeInstances(trx, [a.id, b.id]));
      expect((await tx((trx) => store.getInstance(trx, a.id)))?.stoppedAt).not.toBeNull();
      expect((await tx((trx) => store.getInstance(trx, b.id)))?.stoppedAt).not.toBeNull();
      expect((await tx((trx) => store.getInstance(trx, c.id)))?.stoppedAt).toBeNull();
      expect(await tx((trx) => store.listLiveInstances(trx))).toHaveLength(1);
    });

    it("inserts an instance with stoppedAt null", async () => {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "host-1", pid: 1234 }));
      expect(inst.host).toBe("host-1");
      expect(inst.pid).toBe(1234);
      expect(inst.stoppedAt).toBeNull();
      expect(inst.createdAt).toBeInstanceOf(Date);
    });

    it("ties an instance to its process, and refuses one no row records", async () => {
      const serveInstanceId = await tx((trx) => new DrizzleServeStore().insertInstance(trx));
      const inst = await tx((trx) =>
        store.insertInstance(trx, { host: "h", pid: 1, serveInstanceId }),
      );
      expect(inst.serveInstanceId).toBe(serveInstanceId);
      expect(await tx((trx) => store.getInstance(trx, inst.id))).toEqual(inst);
      expect(await tx((trx) => store.listLiveInstances(trx))).toEqual([inst]);

      const orphan = tx((trx) =>
        store.insertInstance(trx, {
          host: "h",
          pid: 1,
          serveInstanceId: "019d0000-0000-7000-8000-000000000009",
        }),
      );
      expect(await violatedConstraint(orphan, "23503")).toBe(
        "cogmo_instances_serve_instance_id_serve_instances_id_fk",
      );
    });

    it("closeInstance sets stoppedAt", async () => {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      await tx((trx) => store.closeInstance(trx, inst.id));
      const reloaded = await tx((trx) => store.getInstance(trx, inst.id));
      expect(reloaded?.stoppedAt).toBeInstanceOf(Date);
    });

    it("listLiveInstances excludes stopped instances", async () => {
      const a = await tx((trx) => insertSandboxInstance(trx, { host: "a", pid: 1 }));
      const b = await tx((trx) => insertSandboxInstance(trx, { host: "b", pid: 2 }));
      await tx((trx) => store.closeInstance(trx, a.id));
      const live = await tx((trx) => store.listLiveInstances(trx));
      expect(live.map((i) => i.id)).toEqual([b.id]);
    });

    it("getInstance returns null for unknown id", async () => {
      expect(
        await tx((trx) => store.getInstance(trx, "019d0000-0000-7000-8000-000000000099")),
      ).toBeUndefined();
    });
  });

  describe("containers", () => {
    it("inserts a container with starting status and parsed JSONB", async () => {
      const instanceId = await seedInstance();
      const row = await tx((trx) =>
        store.insertContainer(trx, {
          dockerId: "abc123",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          image: "cogmo/devbase:test",
          runtime: "sysbox-runc",
          labels: labels(),
          resourceLimits: RESOURCE_LIMITS,
          ttlExpiresAt: new Date("2026-04-26T00:00:00Z"),
          instanceId,
        }),
      );
      expect(row.dockerId).toBe("abc123");
      expect(row.status).toBe("starting");
      expect(row.depth).toBe(0);
      expect(row.runtime).toBe("sysbox-runc");
      expect(row.labels["cogmo.managed"]).toBe("true");
      expect(row.resourceLimits.cpus).toBe(2);
      expect(row.startedAt).toBeNull();
      expect(row.exitedAt).toBeNull();
      expect(row.reapedReason).toBeNull();
    });

    it("rejects malformed labels at the store boundary", async () => {
      const instanceId = await seedInstance();
      await expect(
        tx((trx) =>
          store.insertContainer(trx, {
            dockerId: "bad",
            parentId: null,
            rootTaskId: TASK_ID,
            depth: 0,
            image: "img",
            runtime: "runc",
            labels: { "cogmo.depth": 0 } as any,
            resourceLimits: RESOURCE_LIMITS,
            ttlExpiresAt: new Date(),
            instanceId,
          }),
        ),
      ).rejects.toThrow();
    });

    it("rejects malformed resourceLimits at the store boundary", async () => {
      const instanceId = await seedInstance();
      await expect(
        tx((trx) =>
          store.insertContainer(trx, {
            dockerId: "bad",
            parentId: null,
            rootTaskId: TASK_ID,
            depth: 0,
            image: "img",
            runtime: "runc",
            labels: labels(),
            resourceLimits: { cpus: -1, memory_bytes: 1, pids: 1 } as any,
            ttlExpiresAt: new Date(),
            instanceId,
          }),
        ),
      ).rejects.toThrow();
    });

    it("rejects malformed labels via raw SQL on read", async () => {
      const instanceId = await seedInstance();
      const id = await insertTaskContainer({ instanceId });
      await db.execute(sql`UPDATE containers SET labels = '{"junk":true}'::jsonb WHERE id = ${id}`);
      await expect(tx((trx) => store.getContainer(trx, id))).rejects.toThrow();
    });

    it("rejects malformed resourceLimits via raw SQL on read", async () => {
      const instanceId = await seedInstance();
      const id = await insertTaskContainer({ instanceId });
      await db.execute(
        sql`UPDATE containers SET resource_limits = '{"junk":true}'::jsonb WHERE id = ${id}`,
      );
      await expect(tx((trx) => store.getContainer(trx, id))).rejects.toThrow();
    });

    it("reads a stored disk_bytes, dropping it", async () => {
      const instanceId = await seedInstance();
      const id = await insertTaskContainer({ instanceId });
      await db.execute(
        sql`UPDATE containers SET resource_limits = '{"cpus":1,"memory_bytes":1,"pids":1,"disk_bytes":1073741824}'::jsonb WHERE id = ${id}`,
      );

      const row = await tx((trx) => store.getContainer(trx, id));

      expect(row?.resourceLimits).toEqual({ cpus: 1, memory_bytes: 1, pids: 1 });
    });

    it("reads a stored CPU limit below one nano-CPU", async () => {
      const instanceId = await seedInstance();
      const id = await insertTaskContainer({ instanceId });
      await db.execute(
        sql`UPDATE containers SET resource_limits = '{"cpus":1e-10,"memory_bytes":1,"pids":1}'::jsonb WHERE id = ${id}`,
      );

      const row = await tx((trx) => store.getContainer(trx, id));

      expect(row?.resourceLimits.cpus).toBe(1e-10);
    });

    it("enforces unique docker_id", async () => {
      const instanceId = await seedInstance();
      await insertTaskContainer({ instanceId, dockerId: "dup" });
      await expect(insertTaskContainer({ instanceId, dockerId: "dup" })).rejects.toThrow();
    });

    describe("transitionContainerStatus", () => {
      const T0 = new Date("2026-04-25T10:00:00Z");
      const T1 = new Date("2026-04-25T10:05:00Z");
      const T2 = new Date("2026-04-25T10:10:00Z");

      it("stamps started_at on starting → running and exited_at on running → exited", async () => {
        const instanceId = await seedInstance();
        const id = await insertTaskContainer({ instanceId });

        const started = await tx((trx) =>
          store.transitionContainerStatus(trx, { id, from: "starting", to: "running", at: T0 }),
        );
        expect(started).toEqual({ kind: "transitioned" });
        let row = await tx((trx) => store.getContainer(trx, id));
        expect(row?.status).toBe("running");
        expect(row?.startedAt?.toISOString()).toBe(T0.toISOString());
        expect(row?.exitedAt).toBeNull();

        const exited = await tx((trx) =>
          store.transitionContainerStatus(trx, { id, from: "running", to: "exited", at: T1 }),
        );
        expect(exited).toEqual({ kind: "transitioned" });
        row = await tx((trx) => store.getContainer(trx, id));
        expect(row?.status).toBe("exited");
        expect(row?.exitedAt?.toISOString()).toBe(T1.toISOString());
      });

      it("from the wrong state returns stale with the row's status and changes nothing", async () => {
        const instanceId = await seedInstance();
        const id = await insertTaskContainer({ instanceId });
        await tx((trx) =>
          store.transitionContainerStatus(trx, { id, from: "starting", to: "running", at: T0 }),
        );
        await tx((trx) =>
          store.transitionContainerStatus(trx, { id, to: "reaped", reason: "cascade", at: T1 }),
        );

        const late = await tx((trx) =>
          store.transitionContainerStatus(trx, { id, from: "running", to: "exited", at: T2 }),
        );
        expect(late).toEqual({ kind: "stale", status: "reaped" });
        const row = await tx((trx) => store.getContainer(trx, id));
        expect(row?.status).toBe("reaped");
        expect(row?.exitedAt?.toISOString()).toBe(T1.toISOString());
      });

      it("exited → reaped keeps the exited_at the exit recorded", async () => {
        const instanceId = await seedInstance();
        const id = await insertTaskContainer({ instanceId });
        await tx((trx) =>
          store.transitionContainerStatus(trx, { id, from: "starting", to: "running", at: T0 }),
        );
        await tx((trx) =>
          store.transitionContainerStatus(trx, { id, from: "running", to: "exited", at: T1 }),
        );

        const reaped = await tx((trx) =>
          store.transitionContainerStatus(trx, { id, to: "reaped", reason: "cascade", at: T2 }),
        );
        expect(reaped).toEqual({ kind: "transitioned" });
        const row = await tx((trx) => store.getContainer(trx, id));
        expect(row?.status).toBe("reaped");
        expect(row?.exitedAt?.toISOString()).toBe(T1.toISOString());
      });

      it("→ reaped lands from any live state and is stale only on a reaped row", async () => {
        const instanceId = await seedInstance();
        const fromStarting = await insertTaskContainer({ instanceId });
        const fromRunning = await insertTaskContainer({ instanceId });
        await tx((trx) =>
          store.transitionContainerStatus(trx, {
            id: fromRunning,
            from: "starting",
            to: "running",
            at: T0,
          }),
        );

        for (const id of [fromStarting, fromRunning]) {
          const first = await tx((trx) =>
            store.transitionContainerStatus(trx, {
              id,
              to: "reaped",
              reason: "ttl_expired",
              at: T1,
            }),
          );
          expect(first).toEqual({ kind: "transitioned" });
          const row = await tx((trx) => store.getContainer(trx, id));
          expect(row?.status).toBe("reaped");
          expect(row?.exitedAt?.toISOString()).toBe(T1.toISOString());

          const again = await tx((trx) =>
            store.transitionContainerStatus(trx, {
              id,
              to: "reaped",
              reason: "ttl_expired",
              at: T2,
            }),
          );
          expect(again).toEqual({ kind: "stale", status: "reaped" });
        }
      });

      it.each([
        "ttl_expired",
        "cascade",
        "dead_instance",
        "crash_reconcile",
        "start_failed",
      ] as const)("→ reaped records %s as the row's reason", async (reason) => {
        const instanceId = await seedInstance();
        const id = await insertTaskContainer({ instanceId });
        expect((await tx((trx) => store.getContainer(trx, id)))?.reapedReason).toBeNull();

        const reaped = await tx((trx) =>
          store.transitionContainerStatus(trx, { id, to: "reaped", reason, at: T1 }),
        );
        expect(reaped).toEqual({ kind: "transitioned" });
        const row = await tx((trx) => store.getContainer(trx, id));
        expect(row?.status).toBe("reaped");
        expect(row?.reapedReason).toBe(reason);
      });

      it("a stale reap keeps the reason the first reap recorded", async () => {
        const instanceId = await seedInstance();
        const id = await insertTaskContainer({ instanceId });
        await tx((trx) =>
          store.transitionContainerStatus(trx, { id, to: "reaped", reason: "cascade", at: T1 }),
        );

        const again = await tx((trx) =>
          store.transitionContainerStatus(trx, { id, to: "reaped", reason: "ttl_expired", at: T2 }),
        );
        expect(again).toEqual({ kind: "stale", status: "reaped" });
        expect((await tx((trx) => store.getContainer(trx, id)))?.reapedReason).toBe("cascade");
      });

      it("the database rejects a reaped row with no reason and a live row with one", async () => {
        const instanceId = await seedInstance();
        const id = await insertTaskContainer({ instanceId });

        const rejectedBy = async (statement: Promise<unknown>): Promise<string> => {
          const error = await statement.then(
            () => null,
            (e: unknown) => e,
          );
          return constraintNameOf(expectDefined(findPgErrorByCode(error, ["23514"]), "pg error"));
        };
        expect(
          await rejectedBy(
            db.execute(sql`UPDATE containers SET status = 'reaped' WHERE id = ${id}`),
          ),
        ).toBe("chk_containers_reaped_reason");
        expect(
          await rejectedBy(
            db.execute(sql`UPDATE containers SET reaped_reason = 'cascade' WHERE id = ${id}`),
          ),
        ).toBe("chk_containers_reaped_reason");
        const row = await tx((trx) => store.getContainer(trx, id));
        expect(row?.status).toBe("starting");
        expect(row?.reapedReason).toBeNull();
      });

      it("throws on an id with no row — callers hold a row they read", async () => {
        await expect(
          tx((trx) =>
            store.transitionContainerStatus(trx, {
              id: "019d0000-0000-7000-8000-000000000099",
              from: "starting",
              to: "running",
              at: T0,
            }),
          ),
        ).rejects.toThrow(/no containers row/);
      });
    });

    it("getContainerByDockerId returns the row", async () => {
      const instanceId = await seedInstance();
      await insertTaskContainer({ instanceId, dockerId: "lookup-me" });
      const row = await tx((trx) => store.getContainerByDockerId(trx, "lookup-me"));
      expect(row?.dockerId).toBe("lookup-me");
    });

    it("getContainer returns null for unknown id", async () => {
      expect(
        await tx((trx) => store.getContainer(trx, "019d0000-0000-7000-8000-000000000099")),
      ).toBeUndefined();
    });

    it("listContainersForInstance returns all rows for the instance, ordered by createdAt", async () => {
      const instA = await seedInstance();
      const instB = (await tx((trx) => insertSandboxInstance(trx, { host: "b", pid: 2 }))).id;
      await insertTaskContainer({ instanceId: instA, dockerId: "a1" });
      await insertTaskContainer({ instanceId: instA, dockerId: "a2" });
      await insertTaskContainer({ instanceId: instB, dockerId: "b1" });

      const rowsA = await tx((trx) => store.listContainersForInstance(trx, instA));
      expect(rowsA.map((r) => r.dockerId)).toEqual(["a1", "a2"]);
      const rowsB = await tx((trx) => store.listContainersForInstance(trx, instB));
      expect(rowsB.map((r) => r.dockerId)).toEqual(["b1"]);
    });

    it("listContainersForTask returns rows in cascade order (depth DESC: children first)", async () => {
      const instanceId = await seedInstance();
      const taskId = "019d0000-0000-7000-8000-000000000010";
      const taskContainer = await tx((trx) =>
        store.insertContainer(trx, {
          dockerId: "task",
          parentId: null,
          rootTaskId: taskId,
          depth: 0,
          image: "img",
          runtime: "runc",
          labels: labels({ "cogmo.root_task": taskId }),
          resourceLimits: RESOURCE_LIMITS,
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      await tx((trx) =>
        store.insertContainer(trx, {
          dockerId: "child",
          parentId: taskContainer.id,
          rootTaskId: taskId,
          depth: 1,
          image: "img",
          runtime: "runc",
          labels: labels({ "cogmo.root_task": taskId, "cogmo.depth": "1" }),
          resourceLimits: RESOURCE_LIMITS,
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );

      const rows = await tx((trx) => store.listContainersForTask(trx, taskId));
      expect(rows.map((r) => r.dockerId)).toEqual(["child", "task"]);
      expect(rows.map((r) => r.depth)).toEqual([1, 0]);
    });

    it("supports the parent_id self-reference", async () => {
      const instanceId = await seedInstance();
      const parentId = await insertTaskContainer({ instanceId, dockerId: "parent" });
      const childId = await insertTaskContainer({
        instanceId,
        dockerId: "child",
        parentId,
        depth: 1,
      });
      const child = await tx((trx) => store.getContainer(trx, childId));
      expect(child?.parentId).toBe(parentId);
    });

    it("rejects an instanceId that does not exist (FK constraint)", async () => {
      await expect(
        insertTaskContainer({ instanceId: "019d0000-0000-7000-8000-0000000000ff" }),
      ).rejects.toThrow();
    });
  });

  describe("networks", () => {
    it("inserts a network with status='created' and parsed JSONB labels", async () => {
      const instanceId = await seedInstance();
      const row = await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "net-abc",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date("2026-04-26T00:00:00Z"),
          instanceId,
        }),
      );
      expect(row.dockerId).toBe("net-abc");
      expect(row.status).toBe("created");
      expect(row.depth).toBe(0);
      expect(row.labels["cogmo.managed"]).toBe("true");
    });

    it("rejects malformed labels at the store boundary", async () => {
      const instanceId = await seedInstance();
      await expect(
        tx((trx) =>
          store.insertNetwork(trx, {
            dockerId: "net-bad",
            parentId: null,
            rootTaskId: TASK_ID,
            depth: 0,
            labels: { "cogmo.depth": 0 } as any,
            ttlExpiresAt: new Date(),
            instanceId,
          }),
        ),
      ).rejects.toThrow();
    });

    it("rejects malformed labels via raw SQL on read", async () => {
      const instanceId = await seedInstance();
      const row = await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "net-corrupt",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      await db.execute(
        sql`UPDATE networks SET labels = '{"junk":true}'::jsonb WHERE id = ${row.id}`,
      );
      await expect(tx((trx) => store.getNetwork(trx, row.id))).rejects.toThrow();
    });

    it("enforces unique docker_id", async () => {
      const instanceId = await seedInstance();
      await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "dup-net",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      await expect(
        tx((trx) =>
          store.insertNetwork(trx, {
            dockerId: "dup-net",
            parentId: null,
            rootTaskId: TASK_ID,
            depth: 0,
            labels: labels(),
            ttlExpiresAt: new Date(),
            instanceId,
          }),
        ),
      ).rejects.toThrow();
    });

    it("transitionNetworkStatus moves created → reaped with its reason, and a second writer is stale", async () => {
      const instanceId = await seedInstance();
      const row = await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "net-1",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      expect(row.reapedReason).toBeNull();

      const first = await tx((trx) =>
        store.transitionNetworkStatus(trx, { id: row.id, reason: "ttl_expired" }),
      );
      const second = await tx((trx) =>
        store.transitionNetworkStatus(trx, { id: row.id, reason: "cascade" }),
      );

      expect(first).toEqual({ kind: "transitioned" });
      expect(second).toEqual({ kind: "stale", status: "reaped" });
      expect(await tx((trx) => store.getNetwork(trx, row.id))).toMatchObject({
        status: "reaped",
        reapedReason: "ttl_expired",
      });
    });

    it("transitionNetworkStatus throws on a missing row", async () => {
      await expect(
        tx((trx) =>
          store.transitionNetworkStatus(trx, {
            id: "019d0000-0000-7000-8000-0000000000ee",
            reason: "gone",
          }),
        ),
      ).rejects.toThrow("no networks row");
    });

    it.each([
      ["a reaped row without a reason", "reaped", null],
      ["a created row with a reason", "created", "gone"],
    ] as const)("the CHECK rejects %s", async (_label, status, reason) => {
      const instanceId = await seedInstance();
      const row = await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "net-check",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      expect(
        await violatedConstraint(
          db.execute(
            sql`UPDATE networks SET status = ${status}, reaped_reason = ${reason} WHERE id = ${row.id}`,
          ),
          "23514",
        ),
      ).toBe("chk_networks_reaped_reason");
    });

    it("getNetworkByDockerId returns the created row, and no reaped one", async () => {
      const instanceId = await seedInstance();
      await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "lookup-net",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      const row = await tx((trx) => store.getNetworkByDockerId(trx, "lookup-net"));
      expect(row?.dockerId).toBe("lookup-net");

      await tx((trx) =>
        store.transitionNetworkStatus(trx, { id: expectDefined(row, "row").id, reason: "gone" }),
      );
      expect(await tx((trx) => store.getNetworkByDockerId(trx, "lookup-net"))).toBeUndefined();
    });

    it("listNetworksForTask returns rows depth DESC", async () => {
      const instanceId = await seedInstance();
      const taskId = "019d0000-0000-7000-8000-000000000020";
      const parentId = await insertTaskContainer({ instanceId, rootTaskId: taskId });
      await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "n-root",
          parentId: null,
          rootTaskId: taskId,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "n-child",
          parentId,
          rootTaskId: taskId,
          depth: 1,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      const rows = await tx((trx) => store.listNetworksForTask(trx, taskId));
      expect(rows.map((r) => r.dockerId)).toEqual(["n-child", "n-root"]);
    });

    it("listCreatedNetworksForTask returns only the task's created rows of the instance", async () => {
      const instanceId = await seedInstance();
      const otherInstance = (await tx((trx) => insertSandboxInstance(trx, { host: "b", pid: 2 })))
        .id;
      const taskId = "019d0000-0000-7000-8000-000000000021";
      const insert = (dockerId: string, rootTaskId: string, instance: string) =>
        tx((trx) =>
          store.insertNetwork(trx, {
            dockerId,
            parentId: null,
            rootTaskId,
            depth: 0,
            labels: labels(),
            ttlExpiresAt: new Date(),
            instanceId: instance,
          }),
        );
      await insert("n-own", taskId, instanceId);
      const reaped = await insert("n-reaped", taskId, instanceId);
      await insert("n-other-instance", taskId, otherInstance);
      await insert("n-other-task", TASK_ID, instanceId);
      await tx((trx) => store.transitionNetworkStatus(trx, { id: reaped.id, reason: "gone" }));

      const rows = await tx((trx) =>
        store.listCreatedNetworksForTask(trx, { rootTaskId: taskId, instanceId }),
      );

      expect(rows.map((r) => r.dockerId)).toEqual(["n-own"]);
    });

    it("listNetworksForInstance scopes by instance", async () => {
      const instA = await seedInstance();
      const instB = (await tx((trx) => insertSandboxInstance(trx, { host: "b", pid: 2 }))).id;
      await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "n-a",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId: instA,
        }),
      );
      await tx((trx) =>
        store.insertNetwork(trx, {
          dockerId: "n-b",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId: instB,
        }),
      );
      expect(
        (await tx((trx) => store.listNetworksForInstance(trx, instA))).map((r) => r.dockerId),
      ).toEqual(["n-a"]);
      expect(
        (await tx((trx) => store.listNetworksForInstance(trx, instB))).map((r) => r.dockerId),
      ).toEqual(["n-b"]);
    });
  });

  describe("volumes", () => {
    it("inserts a volume with status='created' and parsed JSONB labels", async () => {
      const instanceId = await seedInstance();
      const row = await tx((trx) =>
        store.insertVolume(trx, {
          dockerId: "vol-abc",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date("2026-04-26T00:00:00Z"),
          instanceId,
        }),
      );
      expect(row.dockerId).toBe("vol-abc");
      expect(row.status).toBe("created");
      expect(row.labels["cogmo.managed"]).toBe("true");
    });

    function volumeInsert(instanceId: string, dockerId: string) {
      return {
        dockerId,
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        labels: labels(),
        ttlExpiresAt: new Date(),
        instanceId,
      };
    }

    it("the partial index rejects a second created row of one volume name", async () => {
      const instanceId = await seedInstance();
      await tx((trx) => store.insertVolume(trx, volumeInsert(instanceId, "dup-vol")));
      expect(
        await violatedConstraint(
          tx((trx) => store.insertVolume(trx, volumeInsert(instanceId, "dup-vol"))),
          "23505",
        ),
      ).toBe("uq_volumes_docker_id_created");
    });

    it("insertOrRecoverVolume inserts a new name and recovers the live row of a taken one", async () => {
      const instanceId = await seedInstance();
      const first = await tx((trx) =>
        store.insertOrRecoverVolume(trx, volumeInsert(instanceId, "kept")),
      );
      const second = await tx((trx) =>
        store.insertOrRecoverVolume(trx, {
          ...volumeInsert(instanceId, "kept"),
          rootTaskId: "019d0000-0000-7000-8000-0000000000ee",
        }),
      );

      expect(first.kind).toBe("new");
      expect(second).toEqual({ kind: "recovered", row: first.row });
    });

    it("insertOrRecoverVolume inserts over a reaped row of the name", async () => {
      const instanceId = await seedInstance();
      const old = await tx((trx) => store.insertVolume(trx, volumeInsert(instanceId, "again")));
      await tx((trx) => store.transitionVolumeStatus(trx, { id: old.id, reason: "gone" }));

      const fresh = await tx((trx) =>
        store.insertOrRecoverVolume(trx, volumeInsert(instanceId, "again")),
      );

      expect(fresh.kind).toBe("new");
      expect(fresh.row.id).not.toBe(old.id);
    });

    it("a reaped volume name can be created again, and only the live row is its row", async () => {
      const instanceId = await seedInstance();
      const old = await tx((trx) =>
        store.insertVolume(trx, volumeInsert(instanceId, "compose_data")),
      );
      await tx((trx) =>
        store.transitionVolumeStatus(trx, { id: old.id, reason: "removed_by_task" }),
      );
      expect(await tx((trx) => store.getVolumeByDockerId(trx, "compose_data"))).toBeUndefined();

      const fresh = await tx((trx) =>
        store.insertVolume(trx, volumeInsert(instanceId, "compose_data")),
      );

      expect((await tx((trx) => store.getVolumeByDockerId(trx, "compose_data")))?.id).toBe(
        fresh.id,
      );
      expect((await tx((trx) => store.getVolume(trx, old.id)))?.status).toBe("reaped");
    });

    it.each([
      ["a reaped row without a reason", "reaped", null],
      ["a created row with a reason", "created", "superseded"],
    ] as const)("the CHECK rejects %s", async (_label, status, reason) => {
      const instanceId = await seedInstance();
      const row = await tx((trx) => store.insertVolume(trx, volumeInsert(instanceId, "vol-check")));
      expect(
        await violatedConstraint(
          db.execute(
            sql`UPDATE volumes SET status = ${status}, reaped_reason = ${reason} WHERE id = ${row.id}`,
          ),
          "23514",
        ),
      ).toBe("chk_volumes_reaped_reason");
    });

    it("transitionVolumeStatus moves created → reaped with its reason, and a second writer is stale", async () => {
      const instanceId = await seedInstance();
      const row = await tx((trx) => store.insertVolume(trx, volumeInsert(instanceId, "vol-t")));

      const first = await tx((trx) =>
        store.transitionVolumeStatus(trx, { id: row.id, reason: "superseded" }),
      );
      const second = await tx((trx) =>
        store.transitionVolumeStatus(trx, { id: row.id, reason: "gone" }),
      );

      expect(first).toEqual({ kind: "transitioned" });
      expect(second).toEqual({ kind: "stale", status: "reaped" });
      expect(await tx((trx) => store.getVolume(trx, row.id))).toMatchObject({
        status: "reaped",
        reapedReason: "superseded",
      });
    });

    it("transitionVolumeStatus throws on a missing row", async () => {
      await expect(
        tx((trx) =>
          store.transitionVolumeStatus(trx, {
            id: "019d0000-0000-7000-8000-0000000000ef",
            reason: "gone",
          }),
        ),
      ).rejects.toThrow("no volumes row");
    });

    it("rejects malformed labels via raw SQL on read", async () => {
      const instanceId = await seedInstance();
      const row = await tx((trx) =>
        store.insertVolume(trx, {
          dockerId: "vol-corrupt",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      await db.execute(
        sql`UPDATE volumes SET labels = '{"junk":true}'::jsonb WHERE id = ${row.id}`,
      );
      await expect(tx((trx) => store.getVolume(trx, row.id))).rejects.toThrow();
    });

    it("getVolumeByDockerId returns the created row of a name", async () => {
      const instanceId = await seedInstance();
      const row = await tx((trx) => store.insertVolume(trx, volumeInsert(instanceId, "v-1")));
      expect((await tx((trx) => store.getVolumeByDockerId(trx, "v-1")))?.id).toBe(row.id);
    });

    it("listVolumesForTask returns rows depth DESC", async () => {
      const instanceId = await seedInstance();
      const taskId = "019d0000-0000-7000-8000-000000000030";
      const parentId = await insertTaskContainer({ instanceId, rootTaskId: taskId });
      await tx((trx) =>
        store.insertVolume(trx, {
          dockerId: "v-root",
          parentId: null,
          rootTaskId: taskId,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      await tx((trx) =>
        store.insertVolume(trx, {
          dockerId: "v-child",
          parentId,
          rootTaskId: taskId,
          depth: 1,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId,
        }),
      );
      const rows = await tx((trx) => store.listVolumesForTask(trx, taskId));
      expect(rows.map((r) => r.dockerId)).toEqual(["v-child", "v-root"]);
    });

    it("listVolumesForInstance scopes by instance", async () => {
      const instA = await seedInstance();
      const instB = (await tx((trx) => insertSandboxInstance(trx, { host: "b", pid: 2 }))).id;
      await tx((trx) =>
        store.insertVolume(trx, {
          dockerId: "v-a",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId: instA,
        }),
      );
      await tx((trx) =>
        store.insertVolume(trx, {
          dockerId: "v-b",
          parentId: null,
          rootTaskId: TASK_ID,
          depth: 0,
          labels: labels(),
          ttlExpiresAt: new Date(),
          instanceId: instB,
        }),
      );
      expect(
        (await tx((trx) => store.listVolumesForInstance(trx, instA))).map((r) => r.dockerId),
      ).toEqual(["v-a"]);
      expect(
        (await tx((trx) => store.listVolumesForInstance(trx, instB))).map((r) => r.dockerId),
      ).toEqual(["v-b"]);
    });
  });
});
