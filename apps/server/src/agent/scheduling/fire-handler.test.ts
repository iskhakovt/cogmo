/**
 * The fire handler's Inngest wiring over the real agent and owed-event stores
 * on PGlite; the transport store is a stub. `admit-scheduled-fire.test.ts`
 * pins the admission's decisions.
 */

import { InngestTestEngine } from "@inngest/test";
import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { inngest } from "../../inngest/client.js";
import type { EventPublisher } from "../../inngest/durable.js";
import { buildScheduledTaskFireEvent } from "../../inngest/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { startOwedEventRelay } from "../../temporal/owed/relay.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectOk } from "../../test/assertions.js";
import { mockTransportStore } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import { createScheduledTaskFireHandler, type ScheduledTaskFireDeps } from "./fire-handler.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const owedStore = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const SLOT = new Date("2026-05-14T09:00:00.000Z");
const CHANNEL = {
  channelId: "ch-1",
  channelType: "telegram",
  platformAddress: "42",
  receive: "routed" as const,
};

/** A task whose slot the tick fired: the task advanced, the fire `owed`. */
async function seedFire(): Promise<{ taskId: string; fireId: string }> {
  const userId = (await tx((trx) => store.createUser(trx))).id;
  const profileId = (
    await tx((trx) =>
      store
        .createProfile(trx, {
          userId,
          name: "test",
          basePrompt: "be helpful",
          model: "claude-test",
          toolSet: [],
        })
        .then(expectOk),
    )
  ).id;
  const task = await tx((trx) =>
    store.createScheduledTask(trx, {
      userId,
      profileId,
      kind: "recurring",
      cron: "0 9 * * *",
      timezone: "UTC",
      prompt: "morning briefing",
      nextRunAt: new Date("2026-05-15T09:00:00.000Z"),
      enabled: true,
      catchupMissed: false,
      source: "wizard",
    }),
  );
  const { fire } = await tx((trx) =>
    store.insertOrRecoverFire(trx, {
      taskId: task.id,
      scheduledFor: SLOT,
      missedSlots: 0,
      expiresAt: null,
    }),
  );
  return { taskId: task.id, fireId: fire.id };
}

function deps(over: { transport?: Parameters<typeof mockTransportStore>[0] } = {}) {
  const relay = mock<Pick<OwedEventRelay, "wake">>();
  relay.wake.mockResolvedValue(undefined);
  const d: ScheduledTaskFireDeps = {
    runInTx: tx,
    agentStore: store,
    transportStore: mockTransportStore({
      findReachableChannelsForUserProfile: vi.fn().mockResolvedValue([CHANNEL]),
      persistInbound: vi.fn().mockResolvedValue({ id: "019d0000-0000-7000-8000-000000000001" }),
      ...over.transport,
    }),
    owedEvents: owedStore,
    idleTimeoutMs: 5 * 60_000,
    clock: () => new Date("2026-05-14T09:01:00.000Z"),
    relay,
  };
  return { d, relay };
}

function run(d: ScheduledTaskFireDeps, taskId: string) {
  const event = buildScheduledTaskFireEvent({ taskId, scheduledFor: SLOT.toISOString() });
  return new InngestTestEngine({
    function: createScheduledTaskFireHandler(d, inngest),
    events: [{ name: event.name, data: event.data, id: event.id }],
  }).execute();
}

async function pendingEvents() {
  const due = await tx((trx) => owedStore.listDue(trx, { afterId: null, limit: 10 }));
  return due.map((row) => {
    assertKind(row, "parsed");
    return row.row;
  });
}

describe("createScheduledTaskFireHandler", () => {
  it("admits the fire, owes its arrival, wakes the relay and sends nothing itself", async () => {
    const { taskId, fireId } = await seedFire();
    const { d, relay } = deps();

    const { result } = await run(d, taskId);

    expect(result).toMatchObject({
      kind: "dispatched",
      inboundId: "019d0000-0000-7000-8000-000000000001",
    });
    expect((await tx((trx) => store.getFire(trx, fireId)))?.status).toBe("dispatched");
    expect(await pendingEvents()).toEqual([
      expect.objectContaining({
        eventId: "inbound-arrived-019d0000-0000-7000-8000-000000000001",
        event: expect.objectContaining({ name: "inbound/arrived" }),
      }),
    ]);
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("leaves the fire owed and owes nothing when the admission fails", async () => {
    const { taskId, fireId } = await seedFire();
    const { d, relay } = deps({
      transport: { persistInbound: vi.fn().mockRejectedValue(new Error("db blip")) },
    });

    const { error } = await run(d, taskId);

    expect(error).toBeDefined();
    expect((await tx((trx) => store.getFire(trx, fireId)))?.status).toBe("owed");
    expect(await pendingEvents()).toEqual([]);
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("returns a skip without waking the relay", async () => {
    const { taskId } = await seedFire();
    const { d, relay } = deps({
      transport: { findReachableChannelsForUserProfile: vi.fn().mockResolvedValue([]) },
    });

    const { result } = await run(d, taskId);

    expect(result).toEqual({ kind: "skipped", reason: "no_reachable_channel" });
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("leaves the arrival owed when the publisher fails after the admission commits", async () => {
    const { taskId } = await seedFire();
    const { d } = deps();
    await run(d, taskId);
    const publisher = mock<EventPublisher>();
    publisher.send.mockRejectedValue(new Error("engine down"));

    const relay = startOwedEventRelay({
      runInTx: tx,
      store: owedStore,
      publisher,
      dispatcher: { concerns: () => false, check: async () => ok(undefined) },
      bounds: {
        periodMs: 60_000,
        batchSize: 10,
        passMs: 5_000,
        publishMs: 1_000,
        failedPublishesPerPass: 1,
      },
    });
    try {
      await relay.wake();
    } finally {
      await relay.stop();
    }

    expect(publisher.send).toHaveBeenCalled();
    expect(await pendingEvents()).toHaveLength(1);
  });

  it("does not re-run the admission when Inngest replays its cached step", async () => {
    const { taskId } = await seedFire();
    const { d } = deps();
    const lock = vi.spyOn(d.agentStore, "lockScheduledTask");
    const cached = {
      kind: "dispatched",
      conversationId: "conv-cached",
      inboundId: "inbound-cached",
    };
    const event = buildScheduledTaskFireEvent({ taskId, scheduledFor: SLOT.toISOString() });

    const { result } = await new InngestTestEngine({
      function: createScheduledTaskFireHandler(d, inngest),
      events: [{ name: event.name, data: event.data, id: event.id }],
      steps: [{ id: "admit", handler: () => cached }],
    }).execute();

    expect(result).toEqual(cached);
    expect(lock).not.toHaveBeenCalled();
  });

  it("pins the function configuration (event trigger, retries, concurrency)", () => {
    const fn = createScheduledTaskFireHandler(deps().d, inngest);

    expect(fn.opts.id).toBe("scheduled-task-fire");
    expect(fn.opts.retries).toBe(2);
    expect(fn.opts.concurrency).toEqual({ limit: 1, key: "event.data.taskId" });
    expect(fn.opts.triggers?.[0]).toMatchObject({ event: "agent/scheduled-task.fire" });
  });
});
