/// <reference path="../../../test/vitest.d.ts" />

import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { DrizzleServeStore } from "../../serve/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { EGRESS_PROXY_LOCK_KEY, egressProxyLock } from "./proxy-lock.js";

const observer = postgres(fileDatabaseUrl(), { max: 1 });
const lock = egressProxyLock(() =>
  postgres(fileDatabaseUrl(), { max: 1, idle_timeout: 0, max_lifetime: null }),
);

afterAll(async () => {
  await observer.end();
});

/** Ends the connection that holds the lock, as a dropped one would end. */
async function dropHolder(): Promise<void> {
  await observer`
    SELECT pg_terminate_backend(pid) FROM pg_locks
    WHERE locktype = 'advisory' AND objid::bigint = ${EGRESS_PROXY_LOCK_KEY % 2 ** 32}
      AND pid <> pg_backend_pid()`;
}

describe("egressProxyLock (real Postgres)", () => {
  it("has one holder, and the next once it is released", async () => {
    const first = expectDefined(await lock.tryTake(), "the lock");
    expect(await first.held()).toBe(true);
    expect(await lock.tryTake()).toBeNull();
    await first.release();

    const second = expectDefined(await lock.tryTake(), "the released lock");
    await second.release();
  });

  it("knows it lost the lock when its connection dropped, though the client reconnects", async () => {
    const holder = expectDefined(await lock.tryTake(), "the lock");
    await dropHolder();

    await expect.poll(() => holder.held()).toBe(false);
    const next = expectDefined(await lock.tryTake(), "the dropped lock");
    expect(await holder.held()).toBe(false);
    expect(await next.held()).toBe(true);
    await Promise.all([holder.release(), next.release()]);
  });

  it("commits nothing for a process that lost the lock, before or during its transaction", async () => {
    const store = new DrizzleServeStore();
    const instances = async () => (await observer`SELECT id FROM serve_instances`).length;
    const holder = expectDefined(await lock.tryTake(), "the lock");
    await holder.runInTx((tx) => store.insertInstance(tx));
    expect(await instances()).toBe(1);

    await expect(
      holder.runInTx(async (tx) => {
        await store.insertInstance(tx);
        await dropHolder();
      }),
    ).rejects.toThrow();
    await expect(holder.runInTx((tx) => store.insertInstance(tx))).rejects.toThrow("lost");
    expect(await instances()).toBe(1);
    await holder.release();
  });
});
