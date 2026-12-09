import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { DrizzleOwedEventStore, type OwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { AgentStore } from "../store/index.js";
import { DrizzleAgentStore } from "../store/index.js";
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
    catchupMissed: boolean;
    enabled: boolean;
    prompt: string;
  }> = {},
) {
  return tx((trx) =>
    store.createScheduledTask(trx, {
      userId,
      profileId,
      kind: "recurring",
      cron: overrides.cron ?? "0 9 * * *",
      timezone: "UTC",
      prompt: overrides.prompt ?? "morning briefing",
      nextRunAt: overrides.nextRunAt ?? new Date("2026-06-01T09:00:00Z"),
      enabled: overrides.enabled ?? true,
      catchupMissed: overrides.catchupMissed ?? false,
      source: "wizard",
    }),
  );
}

async function seedOneOff(userId: string, profileId: string, nextRunAt: Date) {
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
      catchupMissed: false,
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
      cron: "0 10 * * *",
      nextRunAt: new Date("2026-06-01T08:30:00Z"),
      prompt: "later",
    });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    expect(events.map((e) => e.taskId)).toEqual([t1.id, t2.id]);
    expect(events[0]).toEqual({
      taskId: t1.id,
      userId,
      profileId,
      scheduledFor: "2026-06-01T08:00:00.000Z",
      prompt: "earlier",
    });
    expect(events[1]?.prompt).toBe("later");
  });

  it("advances next_run_at to the first occurrence AFTER now() by default (catchup_missed=false)", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    // Cron fires daily at 09:00 UTC. next_run_at is 3 days in the past;
    // now() is 2026-06-04T08:00. We want one fire and then skip to the
    // first occurrence after now() = 2026-06-04T09:00.
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T09:00:00Z"),
    });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-04T08:00:00Z"),
    });

    expect(events).toHaveLength(1);
    expect(events[0]?.scheduledFor).toBe("2026-06-01T09:00:00.000Z");

    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.nextRunAt.toISOString()).toBe("2026-06-04T09:00:00.000Z");
    expect(after?.lastRunAt?.toISOString()).toBe("2026-06-01T09:00:00.000Z");
    expect(after?.enabled).toBe(true);
  });

  it("advances next_run_at one occurrence at a time when catchup_missed=true", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    // Same shape as the catchup=false test but the row asks for backfill.
    // First tick fires once and advances by ONE day, not all 3.
    const task = await seedRecurring(userId, profileId, {
      nextRunAt: new Date("2026-06-01T09:00:00Z"),
      catchupMissed: true,
    });

    const events = await tick({
      runInTx: tx,
      store,
      now: () => new Date("2026-06-04T08:00:00Z"),
    });

    expect(events).toHaveLength(1);
    expect(events[0]?.scheduledFor).toBe("2026-06-01T09:00:00.000Z");

    const after = await tx((trx) => store.getScheduledTask(trx, task.id));
    expect(after?.nextRunAt.toISOString()).toBe("2026-06-02T09:00:00.000Z");
  });

  it("one-off rows fire once and flip enabled=false", async () => {
    const { userId, profileId } = await seedUserAndProfile();
    const task = await seedOneOff(userId, profileId, new Date("2026-06-01T09:00:00Z"));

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
    await seedRecurring(userId, profileId, { nextRunAt: new Date("2026-01-01T01:00:00Z") });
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

  it("event scheduledFor uses the row's stale fire time, not now()", async () => {
    // Regression guard: a future bug that swapped `row.nextRunAt` for
    // `now` in `buildFirePayload` would silently make catch-up handlers
    // think the fire is "on time" — losing the lateness signal the
    // prompt depends on.
    const { userId, profileId } = await seedUserAndProfile();
    const stale = new Date("2026-06-01T09:00:00Z");
    await seedRecurring(userId, profileId, { nextRunAt: stale });

    const now = new Date("2026-06-04T08:00:00Z");
    const events = await tick({ runInTx: tx, store, now: () => now });

    expect(events[0]?.scheduledFor).toBe(stale.toISOString());
    expect(events[0]?.scheduledFor).not.toBe(now.toISOString());
  });

  it("throws loudly if the store yields a recurring row with cron=null (defense in depth)", async () => {
    // The DB CHECK rejects this combination at insert time, so it
    // should be unreachable. But if a future change drops the CHECK
    // or a raw-SQL admin bypass somehow creates the invariant
    // violation, the ticker must throw rather than silently advance
    // next_run_at to itself (infinite no-op loop).
    const fakeStore = mock<Pick<AgentStore, "lockDueScheduledTasks" | "advanceScheduledTask">>();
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
        enabled: true,
        catchupMissed: false,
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
        data: {
          taskId: task.id,
          userId,
          profileId,
          scheduledFor: "2026-06-01T08:00:00.000Z",
          prompt: "earlier",
        },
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
    expect(after?.nextRunAt.toISOString()).toBe("2026-06-02T09:00:00.000Z");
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
