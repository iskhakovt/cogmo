/**
 * `scheduled-task-fire`'s declaration and its activity over the real agent
 * and owed-event stores on PGlite; the transport store is a stub.
 * `admit-scheduled-fire.test.ts` pins the admission's decisions,
 * `scheduled-task-fire.integration.test.ts` runs the function on the dev server.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { buildScheduledTaskFireEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectOk } from "../../test/assertions.js";
import { mockTransportStore } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { someoneThere } from "../../test/someone-there.js";
import { DrizzleAgentStore } from "../store/index.js";
import {
  createScheduledTaskFireActivities,
  type ScheduledTaskFireActivityDeps,
  scheduledTaskFireFunction,
} from "./scheduled-task-fire.js";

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
const INBOUND_ID = "019d0000-0000-7000-8000-000000000001";
const CHANNEL = {
  channelId: "ch-1",
  channelType: "telegram",
  platformAddress: "42",
  receive: "routed" as const,
  current: null,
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
      lateness: { kind: "next_occurrence" },
      origin: { kind: "unclassed" },
      source: "wizard",
    }),
  );
  const { fire } = await tx((trx) =>
    store.insertOrRecoverFire(trx, {
      scheduleId: task.scheduleId,
      scheduledFor: SLOT,
      missedSlots: 0,
      expiresAt: null,
      initial: { status: "owed" },
    }),
  );
  return { taskId: task.id, fireId: fire.id };
}

function activities(over: { transport?: Parameters<typeof mockTransportStore>[0] } = {}) {
  const relay = mock<Pick<OwedEventRelay, "wake">>();
  relay.wake.mockResolvedValue(undefined);
  const deps: ScheduledTaskFireActivityDeps = {
    runInTx: tx,
    agentStore: store,
    transportStore: mockTransportStore({
      findReachableChannelsForUserProfile: vi.fn().mockResolvedValue([CHANNEL]),
      persistInbound: vi.fn().mockResolvedValue({ id: INBOUND_ID }),
      ...over.transport,
    }),
    owedEvents: owedStore,
    isSomeoneThere: someoneThere(() => false),
    idleTimeoutMs: 5 * 60_000,
    clock: () => new Date("2026-05-14T09:01:00.000Z"),
    relay,
  };
  return { acts: createScheduledTaskFireActivities(deps), relay };
}

async function pendingEvents() {
  const due = await tx((trx) => owedStore.listDue(trx, { afterId: null, limit: 10 }));
  return due.map((row) => {
    assertKind(row, "parsed");
    return row.row;
  });
}

describe("scheduledTaskFireFunction", () => {
  it("runs each fire on a lane of one per task, its job keyed by the event id", () => {
    const event = buildScheduledTaskFireEvent({
      taskId: "task-1",
      scheduledFor: SLOT.toISOString(),
    });

    expect(scheduledTaskFireFunction).toMatchObject({
      id: "scheduled-task-fire",
      trigger: "agent/scheduled-task.fire",
      workflowType: "scheduledTaskFireWorkflow",
      lane: { scope: "scheduled-task-fire", limit: 1 },
      idempotency: null,
      debounce: null,
      cancelOn: null,
      cron: null,
    });
    expect(scheduledTaskFireFunction.lane?.key?.(event)).toBe("task-1");
  });
});

describe("createScheduledTaskFireActivities", () => {
  it("admits the fire, owes its arrival and wakes the relay", async () => {
    const { taskId, fireId } = await seedFire();
    const { acts, relay } = activities();

    const verdict = await acts.admitScheduledFire({ taskId, scheduledFor: SLOT.toISOString() });

    expect(verdict).toMatchObject({ kind: "dispatched", inboundId: INBOUND_ID });
    expect((await tx((trx) => store.getFire(trx, fireId)))?.status).toBe("dispatched");
    expect(await pendingEvents()).toEqual([
      expect.objectContaining({
        eventId: `inbound-arrived-${INBOUND_ID}`,
        event: expect.objectContaining({ name: "inbound/arrived" }),
      }),
    ]);
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("throws for the activity's retry and leaves the fire owed when the admission fails", async () => {
    const { taskId, fireId } = await seedFire();
    const { acts, relay } = activities({
      transport: { persistInbound: vi.fn().mockRejectedValue(new Error("db blip")) },
    });

    await expect(
      acts.admitScheduledFire({ taskId, scheduledFor: SLOT.toISOString() }),
    ).rejects.toThrow("db blip");
    expect((await tx((trx) => store.getFire(trx, fireId)))?.status).toBe("owed");
    expect(await pendingEvents()).toEqual([]);
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("returns a skip without waking the relay", async () => {
    const { taskId } = await seedFire();
    const { acts, relay } = activities({
      transport: { findReachableChannelsForUserProfile: vi.fn().mockResolvedValue([]) },
    });

    await expect(
      acts.admitScheduledFire({ taskId, scheduledFor: SLOT.toISOString() }),
    ).resolves.toEqual({ kind: "skipped", reason: "no_reachable_channel" });
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("returns the committed verdict to a second delivery, owing nothing twice", async () => {
    const { taskId } = await seedFire();
    const findInboundByIdempotencyKey = vi.fn().mockResolvedValue(undefined);
    const { acts, relay } = activities({ transport: { findInboundByIdempotencyKey } });
    const args = { taskId, scheduledFor: SLOT.toISOString() };
    const first = await acts.admitScheduledFire(args);
    assertKind(first, "dispatched");
    // The stub stores nothing: hand back the inbound the first admission persisted.
    findInboundByIdempotencyKey.mockResolvedValue({
      id: first.inboundId,
      conversationId: first.conversationId,
    });

    await expect(acts.admitScheduledFire(args)).resolves.toEqual(first);
    expect(relay.wake).toHaveBeenCalledTimes(2);
    expect(await pendingEvents()).toHaveLength(1);
  });
});
