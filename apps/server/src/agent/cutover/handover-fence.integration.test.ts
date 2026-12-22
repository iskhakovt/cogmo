/// <reference path="../../../test/vitest.d.ts" />

/**
 * The fence between two boots on the real driver (design/temporal-rebuild.md →
 * The steps): one runs a step while the other, holding the bootstrap lock the
 * first one lost, moves the handover to `done`, in both orders.
 */

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { err, ok } from "neverthrow";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import { buildTurnSettledEvent } from "../../temporal/events.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { expectDefined } from "../../test/assertions.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { DrizzleCutoverStore } from "../store/cutovers.js";
import { orchestrationCutovers } from "../store/schema.js";
import { behindHandoverFence } from "./handover-fence.js";

const store = new DrizzleCutoverStore();
const EVENT = buildTurnSettledEvent({ conversationId: "c-1", turnId: "t-1" });

/** A boot with one backend, whose pid the other's wait is read by. */
async function boot() {
  const client = postgres(fileDatabaseUrl(), { max: 1 });
  const [row] = await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const { pid } = expectDefined(row, "pid");
  return { client, pid, runInTx: transactor(drizzle(client, { schema })) };
}

let stepping: Awaited<ReturnType<typeof boot>>;
let finishing: Awaited<ReturnType<typeof boot>>;
let observer: ReturnType<typeof postgres>;
let handoverId: string;

beforeAll(async () => {
  [stepping, finishing] = await Promise.all([boot(), boot()]);
  observer = postgres(fileDatabaseUrl(), { max: 1 });
});

beforeEach(async () => {
  await finishing.runInTx(async (tx) => {
    await tx.delete(owedEvents).where(eq(owedEvents.eventId, EVENT.id));
    const { id } = await store.insertOrReadCutover(tx, "inngest_to_temporal");
    await tx
      .update(orchestrationCutovers)
      .set({ status: "rearming" })
      .where(eq(orchestrationCutovers.id, id));
    handoverId = id;
  });
});

afterAll(async () => {
  await Promise.all([stepping?.client.end(), finishing?.client.end(), observer?.end()]);
});

/** Wait until `pid` waits on a lock. */
const blocked = (pid: number) =>
  vi.waitFor(
    async () => {
      const [activity] = await observer<{ wait: string | null }[]>`
        SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = ${pid}`;
      expect(activity?.wait).toBe("Lock");
    },
    { timeout: 5_000, interval: 10 },
  );

/** One step's write, holding its transaction open for `meanwhile` after it. */
function step(runInTx: Transactor, meanwhile: () => Promise<void>) {
  return behindHandoverFence({ runInTx, store }, handoverId, (fence) =>
    fence.runInTx(async (tx) => {
      await new DrizzleOwedEventStore().record(tx, [EVENT]);
      await meanwhile();
    }),
  );
}

const recorded = async () =>
  (await observer`SELECT 1 FROM owed_events WHERE event_id = ${EVENT.id}`).length;

describe("the handover fence between two boots", () => {
  it("holds the move to done until the step's open transaction commits", async () => {
    let atMove = -1;
    let moved: Promise<unknown> = Promise.resolve();

    const ran = await step(stepping.runInTx, async () => {
      moved = finishing.runInTx(async (tx) => {
        const transition = await store.completeCutover(tx, handoverId);
        atMove = await recorded();
        return transition;
      });
      await blocked(finishing.pid);
    });

    expect(ran).toEqual(ok(undefined));
    expect(await moved).toEqual({ kind: "transitioned" });
    expect(atMove).toBe(1);
  });

  it("stops a step whose transaction began before the move committed, writing nothing", async () => {
    let attempts = 0;
    const counted: Transactor = (cb) =>
      stepping.runInTx((tx) => {
        attempts += 1;
        return cb(tx);
      });

    const ran = await finishing.runInTx(async (tx) => {
      await store.completeCutover(tx, handoverId);
      const waiting = step(counted, async () => undefined);
      await blocked(stepping.pid);
      return { waiting };
    });

    expect(await ran.waiting).toEqual(err("done"));
    // The first raised 40001 at the read; its retry read `done`.
    expect(attempts).toBe(2);
    expect(await recorded()).toBe(0);
  });
});
