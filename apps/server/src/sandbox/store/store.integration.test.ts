/// <reference path="../../../test/vitest.d.ts" />

/** Two writers at one network or volume row on two real connections; PGlite has one. */

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../../db/schemas.js";
import { type Transaction, transactor } from "../../db/transactor.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import { DrizzleSandboxStore, type SandboxObjectInsert } from "./index.js";

const store = new DrizzleSandboxStore();

let sql: ReturnType<typeof postgres>;
let tx: ReturnType<typeof transactor>;
let instanceId: string;

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 2 });
  tx = transactor(drizzle(sql, { schema }));
  instanceId = (await tx((trx) => insertSandboxInstance(trx, { host: "it", pid: 1 }))).id;
});

afterAll(async () => {
  await sql.end();
});

function params(dockerId: string): SandboxObjectInsert {
  return {
    dockerId,
    parentId: null,
    rootTaskId: "019d0000-0000-7000-8000-00000000b001",
    depth: 0,
    labels: {},
    ttlExpiresAt: new Date("2026-12-01T00:00:00Z"),
    instanceId,
  };
}

describe.each([
  {
    kind: "network",
    insert: (trx: Transaction, id: string) => store.insertNetwork(trx, params(id)),
    reap: store.transitionNetworkStatus.bind(store),
    get: store.getNetwork.bind(store),
  },
  {
    kind: "volume",
    insert: (trx: Transaction, id: string) => store.insertVolume(trx, params(id)),
    reap: store.transitionVolumeStatus.bind(store),
    get: store.getVolume.bind(store),
  },
])("a $kind row on two connections", ({ kind, insert, reap, get }) => {
  it("reads stale, past 40001, for a reap whose snapshot another reap outran", async () => {
    const row = await tx((trx) => insert(trx, `${kind}-reaped-twice`));
    let attempts = 0;

    const late = await tx(async (trx) => {
      attempts += 1;
      await get(trx, row.id);
      if (attempts === 1) await tx((first) => reap(first, { id: row.id, reason: "gone" }));
      return reap(trx, { id: row.id, reason: "cascade" });
    });

    expect(late).toEqual({ kind: "stale", status: "reaped" });
    expect(attempts).toBe(2);
    expect(await tx((trx) => get(trx, row.id))).toMatchObject({ reapedReason: "gone" });
  });

  it("takes one of two inserts of a Docker id", async () => {
    const both = await Promise.allSettled([
      tx((trx) => insert(trx, `${kind}-twice`)),
      tx((trx) => insert(trx, `${kind}-twice`)),
    ]);

    expect(both.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
  });
});
