import { Cron } from "croner";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { DrizzleOwedEventStore, type OwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { MemoryOrigin } from "../memory-tags.js";
import { DrizzleAgentStore, type Lateness, type ScheduledTaskFire } from "../store/index.js";
import { scheduledTaskFires } from "../store/schema.js";
import {
  createSchedulingTickerActivities,
  type SchedulingTickerDeps,
  scheduledTaskTickerFunction,
} from "./ticker.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleAgentStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleAgentStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

async function seedUserAndProfile(): Promise<{ userId: string; profileId: string }> {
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
  return { userId, profileId };
}

async function seedRecurring(
  userId: string,
  profileId: string,
  overrides: Partial<{
    nextRunAt: Date;
    cron: string;
    lateness: Lateness;
    enabled: boolean;
    prompt: string;
    origin: MemoryOrigin;
  }> = {},
) {
  return tx((trx) =>
    store.createScheduledTask(trx, {
      userId,
      profileId,
      kind: "recurring",
      cron: overrides.cron ?? "0 8 * * *",
      timezone: "UTC",
      prompt: overrides.prompt ?? "morning briefing",
      nextRunAt: overrides.nextRunAt ?? new Date("2026-06-01T09:00:00Z"),
      enabled: overrides.enabled ?? true,
      lateness: overrides.lateness ?? { kind: "next_occurrence" },
      origin: overrides.origin ?? { kind: "unclassed" },
      source: "wizard",
    }),
  );
}

async function seedOneOff(userId: string, profileId: string, nextRunAt: Date, lateness: Lateness) {
  return tx((trx) =>
    store.createScheduledTask(trx, {
      userId,
      profileId,
      kind: "one_off",
      cron: null,
      timezone: "UTC",
      prompt: "one off",
      nextRunAt,
      enabled: true,
      lateness,
      origin: { kind: "unclassed" },
      source: "agent",
    }),
  );
}

const owedStore = new DrizzleOwedEventStore();

/** One tick's activity over `deps`. */
function advanceDueScheduledTasks(deps: SchedulingTickerDeps) {
  return createSchedulingTickerActivities(deps).advanceDueScheduledTasks();
}

/** One tick over `deps` with the owed-event store and a relay; resolves to the fires it owed, in order. */
async function tick(deps: Omit<SchedulingTickerDeps, "owedEvents" | "relay">) {
  const owed: OwedEvent[] = [];
  const relay = mock<Pick<OwedEventRelay, "wake">>();
  relay.wake.mockResolvedValue(undefined);
  const { picked } = await advanceDueScheduledTasks({
    ...deps,
    owedEvents: {
      record: (trx, events) => {
        owed.push(...events);
        return owedStore.record(trx, events);
      },
    },
    relay,
  });
  expect(picked).toBe(owed.length);
  return owed
    .filter((event) => event.name === "agent/scheduled-task.fire")
    .map((event) => event.data);
}

describe("advanceDueScheduledTasks", () => {
  it("owes no fire when nothing is due", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    await seedRecurring(userId, profileId, { nextRunAt: new Date("2099-01-01T00:00:00Z") });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-01T09:00:00Z"),
    });
    expect(events).toEqual([]);
  });

  it("owes a fire for each due row, in next_run_at order", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const t1 = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
      prompt: "earlier",
    });
    const t2 = await seedRecurring(userId, profileId, {
      cron: "30 8 * * *",
      nextRunAt: new Date("2026-06-01T08:30:00Z"),
      prompt: "later",
    });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    expect(events).toEqual([
      { taskId: t1.id, scheduledFor: "2026-06-01T08:00:00.000Z" },
      { taskId: t2.id, scheduledFor: "2026-06-01T08:30:00.000Z" },
    ]);
  });

  it("fires the latest occurrence of a backlog once, counting the earlier ones, and moves past now", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    // Daily at 09:00, three days behind: 06-01 and 06-02 coalesce into 06-03.
    const task = await seedRecurring(userId, profileId, {
      cron: "0 9 * * *",
      nextRunAt: new Date("2026-06-01T09:00:00Z"),
    });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-04T08:00:00Z"),
    });

    expect(events).toEqual([{ taskId: task.id, scheduledFor: "2026-06-03T09:00:00.000Z" }]);
    const fires = await db.select().from(scheduledTaskFires);
    expect(fires).toEqual([
      expect.objectContaining({ scheduledFor: new Date("2026-06-03T09:00:00Z"), missedSlots: 2 }),
    ]);
    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.nextRunAt.toISOString()).toBe("2026-06-04T09:00:00.000Z");
    expect(after?.lastRunAt?.toISOString()).toBe("2026-06-03T09:00:00.000Z");
    expect(after?.enabled).toBe(true);
  });

  it("includes a slot equal to now in the pick", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      cron: "0 9 * * *",
      nextRunAt: new Date("2026-06-01T09:00:00Z"),
    });

    const events = await tick({ runInTx: tx, store, now: () => new Date("2026-06-02T09:00:00Z") });

    expect(events).toEqual([{ taskId: task.id, scheduledFor: "2026-06-02T09:00:00.000Z" }]);
    expect((await db.select().from(scheduledTaskFires))[0]?.missedSlots).toBe(1);
  });

  it("one-off rows fire once and flip enabled=false", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedOneOff(userId, profileId, new Date("2026-06-01T09:00:00Z"), {
      kind: "none",
    });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-01T09:30:00Z"),
    });

    expect(events).toHaveLength(1);
    expect(events[0]?.taskId).toBe(task.id);

    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.enabled).toBe(false);
    expect(after?.lastRunAt?.toISOString()).toBe("2026-06-01T09:00:00.000Z");
    // next_run_at is left at the original fire time for audit.
    expect(after?.nextRunAt.toISOString()).toBe("2026-06-01T09:00:00.000Z");

    // A second tick after the row is disabled is a no-op.
    const events2 = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2027-01-01T00:00:00Z"),
    });
    expect(events2).toEqual([]);
  });

  it("skips disabled rows even when their next_run_at is in the past", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-01-01T09:00:00Z"),
      enabled: false,
    });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-01T09:00:00Z"),
    });
    expect(events).toEqual([]);
  });

  it("honours the batchSize cap", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    // Three due rows with distinct nextRunAt to keep ordering deterministic.
    await seedRecurring(userId, profileId, {
      cron: "0 1 * * *",
      nextRunAt: new Date("2026-01-01T01:00:00Z"),
    });
    await seedRecurring(userId, profileId, {
      cron: "0 2 * * *",
      nextRunAt: new Date("2026-01-01T02:00:00Z"),
    });
    await seedRecurring(userId, profileId, {
      cron: "0 3 * * *",
      nextRunAt: new Date("2026-01-01T03:00:00Z"),
    });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-01T09:00:00Z"),
      batchSize: 2,
    });
    expect(events).toHaveLength(2);

    // A second tick (still within "now") picks up the remaining row.
    const events2 = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-01T09:00:00Z"),
      batchSize: 2,
    });
    expect(events2).toHaveLength(1);
  });

  it("event scheduledFor is the slot's own time, not now()", async () => {
    // The synthetic inbound states the slot, so a late fire reads as late.
    const { userId, profileId } = await seedUserAndProfile();
    await seedRecurring(userId, profileId, { nextRunAt: new Date("2026-06-01T08:00:00Z") });

    const now = new Date("2026-06-01T08:40:00Z");
    const events = await tick({ runInTx: tx, store, now: () => now });

    expect(events[0]?.scheduledFor).toBe("2026-06-01T08:00:00.000Z");
  });

  it("fires a final slot and disables its task while the rest of the batch advances", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    // 31 February never occurs, so the cursor's slot is the task's last.
    const final = await seedRecurring(userId, profileId, {
      cron: "0 0 31 2 *",
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    const other = await seedRecurring(userId, profileId, {
      cron: "30 8 * * *",
      nextRunAt: new Date("2026-06-01T08:30:00Z"),
    });

    const events = await tick({ runInTx: tx, store, now: () => new Date("2026-06-01T09:30:00Z") });

    expect(events.map((e) => [e.taskId, e.scheduledFor])).toEqual([
      [final.id, "2026-06-01T08:00:00.000Z"],
      [other.id, "2026-06-01T08:30:00.000Z"],
    ]);
    const finalAfter = await tx((trx) => store.getScheduledTask(trx, final.id));
    expect(finalAfter).toMatchObject({
      enabled: false,
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
      lastRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    const otherAfter = await tx((trx) => store.getScheduledTask(trx, other.id));
    expect(otherAfter?.nextRunAt.toISOString()).toBe("2026-06-02T08:30:00.000Z");
  });

  it("throws loudly if the store yields a recurring row with cron=null (defense in depth)", async () => {
    // The DB CHECK rejects this combination at insert time, so it
    // should be unreachable. But if a future change drops the CHECK
    // or a raw-SQL admin bypass somehow creates the invariant
    // violation, the ticker must throw rather than silently advance
    // next_run_at to itself (infinite no-op loop).
    const fakeStore = mock<SchedulingTickerDeps["store"]>();
    fakeStore.lockDueScheduledTasks.mockResolvedValue([
      {
        id: "task-malformed",
        userId: "user-1",
        profileId: "profile-1",
        kind: "recurring",
        cron: null, // <-- the invariant violation
        timezone: "UTC",
        prompt: "x",
        nextRunAt: new Date("2026-06-01T09:00:00Z"),
        lastRunAt: null,
        lastDispatchedFor: null,
        enabled: true,
        lateness: { kind: "next_occurrence" },
        origin: { kind: "unclassed" },
        source: "manual",
        createdAt: new Date("2026-06-01T00:00:00Z"),
      },
    ]);

    await expect(
      tick({
        runInTx: tx,
        store: fakeStore,
        now: () => new Date("2026-06-01T09:30:00Z"),
      }),
    ).rejects.toThrow(/kind='recurring' but cron is null/);
    // And NEVER advances the row (the throw fires before advanceScheduledTask).
    expect(fakeStore.advanceScheduledTask).not.toHaveBeenCalled();
  });
});

describe("advanceDueScheduledTasks's owed fires", () => {
  async function owedRows() {
    const due = await tx((trx) => owedStore.listDue(trx, { afterId: null, limit: 100 }));
    return due.map((row) => {
      assertKind(row, "parsed");
      return { id: row.row.eventId, ...row.row.event };
    });
  }

  function relay() {
    const relay = mock<Pick<OwedEventRelay, "wake">>();
    relay.wake.mockResolvedValue(undefined);
    return relay;
  }

  it("records each fire as owed with the advance, so a retry that finds nothing due keeps them", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
      prompt: "earlier",
    });
    const deps = {
      runInTx: tx,
      store,
      owedEvents: owedStore,
      relay: relay(),
      now: () => new Date("2026-06-01T09:00:00Z"),
    };

    // The first attempt commits and its result is lost; the retry finds the row advanced.
    await advanceDueScheduledTasks(deps);
    await advanceDueScheduledTasks(deps);

    expect(await owedRows()).toEqual([
      {
        id: `${task.id}:2026-06-01T08:00:00.000Z`,
        name: "agent/scheduled-task.fire",
        data: { taskId: task.id, scheduledFor: "2026-06-01T08:00:00.000Z" },
      },
    ]);
  });

  it("wakes the relay once the advance has committed", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    await seedRecurring(userId, profileId, { nextRunAt: new Date("2026-06-01T08:00:00Z") });
    let committed = false;
    const runInTx: Transactor = async (cb) => {
      const result = await tx(cb);
      committed = true;
      return result;
    };
    const woken = relay();
    const committedAtWake: boolean[] = [];
    woken.wake.mockImplementation(async () => {
      committedAtWake.push(committed);
    });

    await advanceDueScheduledTasks({
      runInTx,
      store,
      owedEvents: owedStore,
      relay: woken,
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    expect(committedAtWake).toEqual([true]);
  });

  it("neither records nor wakes when nothing is due", async () => {
    const woken = relay();

    await advanceDueScheduledTasks({
      runInTx: tx,
      store,
      owedEvents: owedStore,
      relay: woken,
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    expect(await owedRows()).toEqual([]);
    expect(woken.wake).not.toHaveBeenCalled();
  });

  it("rolls the advance back when the record fails", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    const owedEvents = mock<Pick<OwedEventStore, "record">>();
    owedEvents.record.mockRejectedValue(new Error("db blip"));
    const woken = relay();

    await expect(
      advanceDueScheduledTasks({
        runInTx: tx,
        store,
        owedEvents,
        relay: woken,
        now: () => new Date("2026-06-01T09:00:00Z"),
      }),
    ).rejects.toThrow("db blip");

    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.nextRunAt.toISOString()).toBe("2026-06-01T08:00:00.000Z");
    expect(woken.wake).not.toHaveBeenCalled();
  });

  it("keeps the advance when a fire's id is refused, waiting for an operator", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    const owedEvents = mock<Pick<OwedEventStore, "record">>();
    owedEvents.record.mockResolvedValue([
      {
        kind: "refused",
        eventId: `${task.id}:2026-06-01T08:00:00.000Z`,
        reason: "invalid_event",
      },
    ]);
    const woken = relay();

    await advanceDueScheduledTasks({
      runInTx: tx,
      store,
      owedEvents,
      relay: woken,
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.nextRunAt.toISOString()).toBe("2026-06-02T08:00:00.000Z");
    expect(woken.wake).toHaveBeenCalledOnce();
  });

  it("logs a refused fire once, after the commit, when the transaction is retried", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    const eventId = `${task.id}:2026-06-01T08:00:00.000Z`;
    const owedEvents = mock<Pick<OwedEventStore, "record">>();
    owedEvents.record.mockResolvedValue([{ kind: "refused", eventId, reason: "invalid_event" }]);
    // The first attempt rolls back, as a serialization failure's does, and the transactor retries.
    const rollback = new Error("serialization failure");
    const runInTx: Transactor = async (cb) => {
      await tx(async (trx) => {
        await cb(trx);
        throw rollback;
      }).catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
      return tx(cb);
    };
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    try {
      await advanceDueScheduledTasks({
        runInTx,
        store,
        owedEvents,
        relay: relay(),
        now: () => new Date("2026-06-01T09:00:00Z"),
      });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { eventId, reason: "invalid_event" },
        "owed scheduled-task fire is refused",
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("advanceDueScheduledTasks's fires", () => {
  const NOW = new Date("2026-06-01T09:00:00Z");

  async function fireRows() {
    return db.select().from(scheduledTaskFires);
  }

  it.each([
    // The next occurrence, 06-02 08:00, is later than now + 5 minutes.
    { lateness: { kind: "next_occurrence" as const }, expiresAt: new Date("2026-06-02T08:00:00Z") },
    {
      lateness: { kind: "grace" as const, seconds: 7200 },
      expiresAt: new Date("2026-06-01T10:00:00Z"),
    },
    { lateness: { kind: "none" as const }, expiresAt: null },
  ])(
    "writes the slot's fire owed with its $lateness.kind deadline",
    async ({ lateness, expiresAt }) => {
      const { userId, profileId } = await seedUserAndProfile();
      const task = await seedRecurring(userId, profileId, {
        nextRunAt: new Date("2026-06-01T08:00:00Z"),
        lateness,
      });

      await tick({ runInTx: tx, store, now: () => NOW });

      expect(await fireRows()).toEqual([
        expect.objectContaining({
          taskId: task.id,
          scheduledFor: new Date("2026-06-01T08:00:00Z"),
          status: "owed",
          missedSlots: 0,
          expiresAt,
          skipReason: null,
          resolvedAt: null,
        }),
      ]);
    },
  );

  it("floors a next_occurrence deadline at now plus five minutes", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    // Every minute, ticked at second 50: the next occurrence is ten seconds away.
    await seedRecurring(userId, profileId, {
      cron: "* * * * *",
      nextRunAt: new Date("2026-06-01T09:00:00Z"),
    });
    const now = new Date("2026-06-01T09:00:50Z");

    await tick({ runInTx: tx, store, now: () => now });

    expect(await fireRows()).toEqual([
      expect.objectContaining({
        scheduledFor: new Date("2026-06-01T09:00:00Z"),
        expiresAt: new Date("2026-06-01T09:05:50Z"),
      }),
    ]);
  });

  it.each([
    {
      lateness: { kind: "grace" as const, seconds: 600 },
      expiresAt: new Date("2026-06-01T08:10:00Z"),
    },
    { lateness: { kind: "none" as const }, expiresAt: null },
  ])(
    "gives a one-off a $lateness.kind deadline counted from its run time",
    async ({ lateness, expiresAt }) => {
      const { userId, profileId } = await seedUserAndProfile();
      await seedOneOff(userId, profileId, new Date("2026-06-01T08:00:00Z"), lateness);

      await tick({ runInTx: tx, store, now: () => new Date("2026-06-01T08:05:00Z") });

      expect(await fireRows()).toEqual([
        expect.objectContaining({ status: "owed", missedSlots: 0, expiresAt }),
      ]);
    },
  );

  it("writes a slot already past its grace skipped expired, owes nothing, and still advances", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
      lateness: { kind: "grace", seconds: 300 },
    });

    const record = vi.fn<OwedEventStore["record"]>();
    const { picked } = await advanceDueScheduledTasks({
      runInTx: tx,
      store,
      owedEvents: { record },
      relay: { wake: async () => undefined },
      now: () => NOW,
    });

    expect(picked).toBe(1);
    expect(record).not.toHaveBeenCalled();
    expect(await fireRows()).toEqual([
      expect.objectContaining({
        scheduledFor: new Date("2026-06-01T08:00:00Z"),
        status: "skipped",
        skipReason: "expired",
        resolvedAt: NOW,
        expiresAt: new Date("2026-06-01T08:05:00Z"),
      }),
    ]);
    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.nextRunAt).toEqual(new Date("2026-06-02T08:00:00Z"));
  });

  it.each([
    {
      label: "every 15 minutes",
      cron: "*/15 * * * *",
      timezone: "UTC",
      from: "2026-06-01T00:00:00Z",
      now: "2026-06-01T09:07:00Z",
    },
    {
      label: "weekdays at 09:00",
      cron: "0 9 * * 1-5",
      timezone: "UTC",
      from: "2026-05-01T09:00:00Z",
      now: "2026-06-01T12:00:00Z",
    },
    {
      label: "01:30 across the London DST gap",
      cron: "30 1 * * *",
      timezone: "Europe/London",
      from: "2026-03-27T01:30:00Z",
      now: "2026-03-31T12:00:00Z",
    },
    {
      label: "01:30 across the London DST fold",
      cron: "30 1 * * *",
      timezone: "Europe/London",
      from: "2026-10-23T00:30:00Z",
      now: "2026-10-27T12:00:00Z",
    },
  ])(
    "picks the latest slot and counts the missed ones as forward enumeration does: $label",
    async ({ cron, timezone, from, now }) => {
      const { userId, profileId } = await seedUserAndProfile();
      const task = await seedRecurring(userId, profileId, { cron, nextRunAt: new Date(from) });
      await db.execute(
        sql`UPDATE scheduled_tasks SET timezone = ${timezone} WHERE id = ${task.id}`,
      );

      // Forward enumeration from the cursor: every occurrence in [from, now].
      const enumerator = new Cron(cron, { timezone, paused: true });
      const slots: Date[] = [];
      for (
        let run = enumerator.nextRun(new Date(new Date(from).getTime() - 1));
        run !== null && run.getTime() <= new Date(now).getTime();
        run = enumerator.nextRun(run)
      ) {
        slots.push(run);
      }
      const latest = expectDefined(slots.at(-1), "latest slot");

      expect(await tick({ runInTx: tx, store, now: () => new Date(now) })).toEqual([
        { taskId: task.id, scheduledFor: latest.toISOString() },
      ]);
      expect(await fireRows()).toEqual([
        expect.objectContaining({ scheduledFor: latest, missedSlots: slots.length - 1 }),
      ]);
    },
  );

  it("caps the missed slots at 1,000", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    await seedRecurring(userId, profileId, {
      cron: "* * * * *",
      nextRunAt: new Date("2026-06-01T00:00:00Z"),
    });

    await tick({ runInTx: tx, store, now: () => new Date("2026-06-03T00:00:00Z") });

    expect(await fireRows()).toEqual([
      expect.objectContaining({
        scheduledFor: new Date("2026-06-03T00:00:00Z"),
        missedSlots: 1000,
      }),
    ]);
  });

  it("rolls the fire and its event back with the advance", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    const owedEvents = mock<Pick<OwedEventStore, "record">>();
    owedEvents.record.mockRejectedValue(new Error("db blip"));
    const relay = mock<Pick<OwedEventRelay, "wake">>();

    await expect(
      advanceDueScheduledTasks({ runInTx: tx, store, owedEvents, relay, now: () => NOW }),
    ).rejects.toThrow("db blip");

    expect(await fireRows()).toEqual([]);
    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.nextRunAt).toEqual(new Date("2026-06-01T08:00:00Z"));
  });

  it("owes nothing for a slot whose fire exists: only the insert arm owes", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const slot = new Date("2026-06-01T08:00:00Z");
    const task = await seedRecurring(userId, profileId, { nextRunAt: slot });
    await tx((trx) =>
      store.insertOrRecoverFire(trx, {
        taskId: task.id,
        scheduledFor: slot,
        missedSlots: 0,
        expiresAt: null,
        initial: { status: "owed" },
      }),
    );

    const record = vi.fn<OwedEventStore["record"]>();
    const { picked } = await advanceDueScheduledTasks({
      runInTx: tx,
      store,
      owedEvents: { record },
      relay: { wake: async () => undefined },
      now: () => NOW,
    });

    expect(picked).toBe(1);
    expect(record).not.toHaveBeenCalled();
    expect(await fireRows()).toHaveLength(1);
    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.nextRunAt).toEqual(new Date("2026-06-02T08:00:00Z"));
  });

  it("disables a task whose schedule does not parse, fires nothing for it, and advances the rest", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const broken = await seedRecurring(userId, profileId, {
      cron: "0 9 * * *",
      nextRunAt: new Date("2026-06-01T07:00:00Z"),
    });
    await db.execute(
      sql`UPDATE scheduled_tasks SET timezone = 'Nowhere/Bad' WHERE id = ${broken.id}`,
    );
    const other = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const owed: OwedEvent[] = [];

    try {
      const { picked } = await advanceDueScheduledTasks({
        runInTx: tx,
        store,
        owedEvents: {
          record: (trx, events) => {
            owed.push(...events);
            return owedStore.record(trx, events);
          },
        },
        relay: { wake: async () => undefined },
        now: () => NOW,
      });

      expect(picked).toBe(2);
      expect(owed.map((event) => event.data)).toEqual([
        { taskId: other.id, scheduledFor: "2026-06-01T08:00:00.000Z" },
      ]);
      const brokenAfter = await tx((trx) => store.getScheduledTask(trx, broken.id));
      expect(brokenAfter).toMatchObject({
        enabled: false,
        nextRunAt: new Date("2026-06-01T07:00:00Z"),
        lastRunAt: null,
      });
      expect(error).toHaveBeenCalledWith(
        { taskId: broken.id, err: expect.stringContaining("Nowhere/Bad") },
        "scheduled task's schedule does not parse; disabled",
      );
    } finally {
      error.mockRestore();
    }
  });

  it("tells the owner once which schedule was switched off and why", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const broken = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T07:00:00Z"),
      origin: { kind: "class", name: "sealed" },
    });
    await db.execute(
      sql`UPDATE scheduled_tasks SET cron = '0 25 * * *', prompt = 'Send the "daily" brief' WHERE id = ${broken.id}`,
    );
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    try {
      await advanceDueScheduledTasks({
        runInTx: tx,
        store,
        owedEvents: owedStore,
        relay: { wake: async () => undefined },
        now: () => NOW,
      });

      const notices = (await tx((trx) => store.listScheduledTasks(trx, userId))).filter(
        (task) => task.id !== broken.id,
      );
      expect(notices).toEqual([
        expect.objectContaining({
          profileId,
          kind: "one_off",
          enabled: true,
          nextRunAt: NOW,
          lateness: { kind: "none" },
          // It quotes a prompt whose class it doesn't carry over.
          origin: { kind: "unknown" },
        }),
      ]);
      const notice = expectDefined(notices[0], "notice");
      expect(notice.prompt).toContain(`Its id is ${broken.id}`);
      expect(notice.prompt).toContain('Send the \\"daily\\" brief');
      expect(notice.prompt).toContain('The schedule is "0 25 * * *"');
      expect(notice.prompt).toMatch(/The reason: ".*25.*"/);

      // The next tick fires the notice, and writes no second one.
      expect(
        await tick({ runInTx: tx, store, now: () => new Date(NOW.getTime() + 60_000) }),
      ).toEqual([{ taskId: notice.id, scheduledFor: NOW.toISOString() }]);
      expect(await tx((trx) => store.listScheduledTasks(trx, userId))).toHaveLength(2);

      // Enabled again unrepaired, it is switched off again without a second message.
      await tx((trx) => store.enableScheduledTask(trx, broken.id));
      await advanceDueScheduledTasks({
        runInTx: tx,
        store,
        owedEvents: owedStore,
        relay: { wake: async () => undefined },
        now: () => new Date(NOW.getTime() + 120_000),
      });
      expect(await tx((trx) => store.getScheduledTask(trx, broken.id))).toMatchObject({
        enabled: false,
      });
      expect(await tx((trx) => store.listScheduledTasks(trx, userId))).toHaveLength(2);
    } finally {
      error.mockRestore();
    }
  });

  it("disables a task whose cron is empty as one that does not parse, and advances the rest", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const broken = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T07:00:00Z"),
    });
    await db.execute(sql`UPDATE scheduled_tasks SET cron = '' WHERE id = ${broken.id}`);
    const other = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const owed: OwedEvent[] = [];

    try {
      const { picked } = await advanceDueScheduledTasks({
        runInTx: tx,
        store,
        owedEvents: {
          record: (trx, events) => {
            owed.push(...events);
            return owedStore.record(trx, events);
          },
        },
        relay: { wake: async () => undefined },
        now: () => NOW,
      });

      expect(picked).toBe(2);
      expect(owed.map((event) => event.data)).toEqual([
        { taskId: other.id, scheduledFor: "2026-06-01T08:00:00.000Z" },
      ]);
      expect(await tx((trx) => store.getScheduledTask(trx, broken.id))).toMatchObject({
        enabled: false,
        lastRunAt: null,
      });
      expect(error).toHaveBeenCalledWith(
        { taskId: broken.id, err: expect.any(String) },
        "scheduled task's schedule does not parse; disabled",
      );
    } finally {
      error.mockRestore();
    }
  });

  it("fires the last occurrence of a schedule once, with the earlier ones counted, and disables it", async () => {
    // croner searches no further than the year 2999: a yearly cron's last slot.
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      cron: "0 0 1 1 *",
      nextRunAt: new Date("2998-01-01T00:00:00Z"),
    });
    const later = new Date("2999-06-01T00:00:00Z");

    expect(await tick({ runInTx: tx, store, now: () => later })).toEqual([
      { taskId: task.id, scheduledFor: "2999-01-01T00:00:00.000Z" },
    ]);
    expect(await fireRows()).toEqual([
      expect.objectContaining({
        missedSlots: 1,
        // No next occurrence: the five-minute floor alone.
        expiresAt: new Date(later.getTime() + 5 * 60_000),
      }),
    ]);
    expect(await tx((trx) => store.getScheduledTask(trx, task.id))).toMatchObject({
      enabled: false,
      nextRunAt: new Date("2999-01-01T00:00:00Z"),
      lastRunAt: new Date("2999-01-01T00:00:00Z"),
    });
    expect(await tick({ runInTx: tx, store, now: () => later })).toEqual([]);
  });

  it("never fires an exhausted task's last slot again, re-enabled after its fire was pruned", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      cron: "0 0 1 1 *",
      nextRunAt: new Date("2999-01-01T00:00:00Z"),
    });
    const later = new Date("2999-06-01T00:00:00Z");
    expect(await tick({ runInTx: tx, store, now: () => later })).toHaveLength(1);
    await db.execute(sql`DELETE FROM scheduled_task_fires WHERE task_id = ${task.id}`);
    await db.execute(sql`UPDATE scheduled_tasks SET enabled = true WHERE id = ${task.id}`);

    expect(await tick({ runInTx: tx, store, now: () => later })).toEqual([]);
  });

  it("never picks a one-off that has fired, even re-enabled", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedOneOff(userId, profileId, new Date("2026-06-01T08:00:00Z"), {
      kind: "none",
    });
    expect(await tick({ runInTx: tx, store, now: () => NOW })).toHaveLength(1);
    await db.execute(sql`UPDATE scheduled_tasks SET enabled = true WHERE id = ${task.id}`);

    expect(await tick({ runInTx: tx, store, now: () => NOW })).toEqual([]);
  });

  it("sweeps after the advance: expires owed fires past their deadline and prunes old resolved ones", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2099-01-01T00:00:00Z"),
    });
    const insert = (scheduledFor: Date, expiresAt: Date | null) =>
      tx((trx) =>
        store.insertOrRecoverFire(trx, {
          taskId: task.id,
          scheduledFor,
          missedSlots: 0,
          expiresAt,
          initial: { status: "owed" },
        }),
      );
    const expired = await insert(new Date("2026-05-31T09:00:00Z"), NOW);
    const live = await insert(new Date("2026-05-31T10:00:00Z"), null);
    const old = await insert(new Date("2026-04-01T09:00:00Z"), null);
    await tx((trx) => store.claimFire(trx, old.fire.id, new Date("2026-04-01T09:01:00Z")));
    const recent = await insert(new Date("2026-05-20T09:00:00Z"), null);
    await tx((trx) => store.claimFire(trx, recent.fire.id, new Date("2026-05-20T09:01:00Z")));

    await tick({ runInTx: tx, store, now: () => NOW });

    const byId = new Map<string, ScheduledTaskFire | undefined>();
    for (const { fire } of [expired, live, old, recent]) {
      byId.set(fire.id, await tx((trx) => store.getFire(trx, fire.id)));
    }
    expect(byId.get(expired.fire.id)).toMatchObject({
      status: "skipped",
      skipReason: "expired",
      resolvedAt: NOW,
    });
    expect(byId.get(live.fire.id)?.status).toBe("owed");
    expect(byId.get(old.fire.id)).toBeUndefined();
    expect(byId.get(recent.fire.id)?.status).toBe("dispatched");
  });
});

describe("scheduledTaskTickerFunction", () => {
  it("is a cron alone, every minute", () => {
    expect(scheduledTaskTickerFunction).toMatchObject({
      id: "scheduled-task-ticker",
      workflowType: "scheduledTaskTickerWorkflow",
      trigger: null,
      lane: null,
      cron: { schedule: "* * * * *", paused: false },
    });
  });
});
