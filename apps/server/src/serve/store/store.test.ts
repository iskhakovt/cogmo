import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleServeStore } from "./index.js";
import { serveHeartbeats } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleServeStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const instance = () => tx((trx) => store.insertInstance(trx));
const live = () => tx((trx) => store.getLiveListener(trx));

async function listening(): Promise<string> {
  const id = await instance();
  await tx((trx) => store.startListener(trx, id));
  expect(await tx((trx) => store.listenerListening(trx, id))).toBe(true);
  return id;
}

async function rowOf(id: string) {
  const [row] = await db.select().from(serveHeartbeats).where(eq(serveHeartbeats.instanceId, id));
  return row && { state: row.egressListener, failure: row.failure };
}

async function age(id: string, seconds: number): Promise<void> {
  await db
    .update(serveHeartbeats)
    .set({ heartbeatAt: sql`now() - make_interval(secs => ${seconds})` })
    .where(eq(serveHeartbeats.instanceId, id));
}

/** What `query` rejected with; a query that succeeds fails the test. */
function rejected(query: PromiseLike<unknown>): Promise<unknown> {
  return Promise.resolve(query).then(
    () => expect.fail("the database accepted it"),
    (e: unknown) => e,
  );
}

describe("DrizzleServeStore", () => {
  it("counts a listener only between listening and its end", async () => {
    const id = await instance();
    expect(await live()).toBeNull();
    await tx((trx) => store.startListener(trx, id));
    expect(await live()).toBeNull();
    await tx((trx) => store.listenerListening(trx, id));
    expect(await live()).toEqual({ id: expect.any(String) });

    await tx((trx) => store.listenerStopped(trx, id));
    expect(await live()).toBeNull();
    expect(await rowOf(id)).toEqual({ state: "stopped", failure: null });
  });

  it("counts a listener for 90 seconds after its last heartbeat", async () => {
    const id = await listening();
    await age(id, 85);
    expect(await live()).not.toBeNull();
    await age(id, 95);
    expect(await live()).toBeNull();

    await tx((trx) => store.heartbeat(trx, id));
    expect(await live()).not.toBeNull();
  });

  it("stops every other instance's listener when one starts", async () => {
    const [crashed, failed] = [await listening(), await listening()];
    await tx((trx) => store.listenerFailed(trx, failed, "start_failed"));
    const next = await instance();
    await tx((trx) => store.startListener(trx, next));

    expect(await rowOf(crashed)).toEqual({ state: "stopped", failure: null });
    expect(await rowOf(failed)).toEqual({ state: "stopped", failure: null });
    expect(await rowOf(next)).toEqual({ state: "starting", failure: null });
  });

  it("names why a listener failed until it starts again", async () => {
    const id = await listening();
    expect(await tx((trx) => store.listenerFailed(trx, id, "probe_failed"))).toBe(true);
    expect(await rowOf(id)).toEqual({ state: "failed", failure: "probe_failed" });
    expect(await tx((trx) => store.listenerFailed(trx, id, "start_failed"))).toBe(false);

    await tx((trx) => store.startListener(trx, id));
    expect(await rowOf(id)).toEqual({ state: "starting", failure: null });
  });

  it("does not call a stopped listener listening", async () => {
    const id = await instance();
    await tx((trx) => store.startListener(trx, id));
    await tx((trx) => store.listenerStopped(trx, id));

    expect(await tx((trx) => store.listenerListening(trx, id))).toBe(false);
    expect(await rowOf(id)).toEqual({ state: "stopped", failure: null });
  });

  it("holds a failure on a failed row alone", async () => {
    const id = await listening();

    expectPgError(
      await rejected(
        db
          .update(serveHeartbeats)
          .set({ failure: "start_failed" })
          .where(eq(serveHeartbeats.instanceId, id)),
      ),
      "23514",
      "chk_serve_heartbeats_failure",
    );
  });
});
