/// <reference path="../../test/vitest.d.ts" />

/**
 * `insertOrSupersedeVolume` raced on two real connections: PGlite has one,
 * so the unit tier cannot. The winner's create of the name is uncommitted
 * when the loser's REPEATABLE READ snapshot is taken, so the loser's
 * conflict arm raises `40001`, and the transactor's retry lands on the
 * winner's row.
 */

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../db/schemas.js";
import { type Transaction, transactor } from "../db/transactor.js";
import { assertKind, expectDefined } from "../test/assertions.js";
import { fileDatabaseUrl } from "../test/integration-file.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import { insertOrSupersedeVolume } from "./insert-or-supersede-volume.js";
import type { VolumeRecord } from "./proxy/index.js";
import { DrizzleSandboxStore, type VolumeRow } from "./store/index.js";
import { cogmoInstances, containers, sandboxObjects } from "./store/schema.js";

const TASK_ID = "019d0000-0000-7000-8000-00000000a001";
const OTHER_TASK_ID = "019d0000-0000-7000-8000-00000000a002";
const TTL = new Date("2026-12-01T00:00:00.000Z");
const store = new DrizzleSandboxStore();

let winnerSql: ReturnType<typeof postgres>;
let loserSql: ReturnType<typeof postgres>;
let observerSql: ReturnType<typeof postgres>;
let loserPid: number;
let instanceId: string;
let parentId: string;

beforeAll(async () => {
  // One backend per client, so the loser's transaction runs on the pid polled below.
  winnerSql = postgres(fileDatabaseUrl(), { max: 1 });
  loserSql = postgres(fileDatabaseUrl(), { max: 1 });
  observerSql = postgres(fileDatabaseUrl(), { max: 1 });
  const [row] = await loserSql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  loserPid = expectDefined(row, "loser pid").pid;
  await transactor(drizzle(observerSql, { schema }))(async (trx) => {
    instanceId = (await insertSandboxInstance(trx, { host: "it", pid: 1 })).id;
    parentId = (
      await store.insertContainer(trx, {
        dockerId: "race-task-container",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        image: "devbase",
        runtime: "runc",
        labels: {},
        resourceLimits: { cpus: 1, memory_bytes: 1024 ** 3, pids: 64 },
        ttlExpiresAt: TTL,
        instanceId,
      })
    ).id;
  });
});

afterAll(async () => {
  await transactor(drizzle(observerSql, { schema }))(async (trx) => {
    await trx.delete(sandboxObjects).where(eq(sandboxObjects.instanceId, instanceId));
    await trx.delete(containers).where(eq(containers.instanceId, instanceId));
    await trx.delete(cogmoInstances).where(eq(cogmoInstances.id, instanceId));
  });
  await Promise.all([winnerSql.end(), loserSql.end(), observerSql.end()]);
});

function record(dockerId: string, rootTaskId: string): VolumeRecord {
  return {
    dockerId,
    parentId,
    rootTaskId,
    depth: 1,
    labels: { "cogmo.managed": "true" },
    ttlExpiresAt: TTL,
    instanceId,
  };
}

/**
 * The winner inserts `winning` and commits once the loser's create of the
 * same name, run through the transactor, is waiting on the uncommitted row.
 */
async function race(winning: VolumeRecord, losing: VolumeRecord) {
  let attempts = 0;
  const runInTx = <T>(cb: (trx: Transaction) => Promise<T>) =>
    transactor(drizzle(loserSql, { schema }))((trx) => {
      attempts += 1;
      return cb(trx);
    });
  const { winner, outcome } = await drizzle(winnerSql, { schema }).transaction(async (trx) => {
    const winner: VolumeRow = await store.insertVolume(trx, winning);
    const outcome = insertOrSupersedeVolume(
      { store, runInTx },
      {
        volume: losing,
        answered: { "cogmo.root_task": losing.rootTaskId, "cogmo.instance": instanceId },
      },
    );
    await vi.waitFor(
      async () => {
        const [activity] = await observerSql<{ wait: string | null }[]>`
          SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = ${loserPid}`;
        expect(activity?.wait).toBe("Lock");
      },
      { timeout: 5_000, interval: 10 },
    );
    return { winner, outcome };
  });
  return { winner, loser: await outcome, attempts };
}

describe("insertOrSupersedeVolume against a concurrent create (real Postgres)", () => {
  it("returns the winner's row to the same task's loser as existing, past 40001", async () => {
    const { winner, loser, attempts } = await race(
      record("race-same", TASK_ID),
      record("race-same", TASK_ID),
    );

    expect(loser._unsafeUnwrap()).toEqual({ kind: "existing", row: winner });
    expect(attempts).toBe(2);
  });

  it("supersedes another task's winning row for the loser, past 40001", async () => {
    const { winner, loser, attempts } = await race(
      record("race-other", OTHER_TASK_ID),
      record("race-other", TASK_ID),
    );

    const superseded = loser._unsafeUnwrap();
    assertKind(superseded, "superseded");
    expect(superseded.row).toMatchObject({ rootTaskId: TASK_ID, status: "created" });
    expect(attempts).toBe(2);
    const old = await transactor(drizzle(observerSql, { schema }))((trx) =>
      store.getVolume(trx, winner.id),
    );
    expect(old).toMatchObject({ status: "reaped", reapedReason: "superseded" });
  });

  it("tells the insert arm from the conflict arm by xmax on the real driver", async () => {
    const runInTx = transactor(drizzle(observerSql, { schema }));
    const params = record("arms", TASK_ID);

    const first = await runInTx((trx) => store.insertOrRecoverVolume(trx, params));
    const second = await runInTx((trx) => store.insertOrRecoverVolume(trx, params));

    expect(first.kind).toBe("new");
    expect(second).toEqual({ kind: "recovered", row: first.row });
  });

  it("infers the partial index under a generic plan, as a prepared statement's sixth run uses", async () => {
    const runInTx = transactor(drizzle(observerSql, { schema }));
    const params = record("generic-plan", TASK_ID);

    const kinds = await runInTx(async (trx) => {
      await trx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
      const first = await store.insertOrRecoverVolume(trx, params);
      const second = await store.insertOrRecoverVolume(trx, params);
      return [first.kind, second.kind];
    });

    expect(kinds).toEqual(["new", "recovered"]);
  });
});
