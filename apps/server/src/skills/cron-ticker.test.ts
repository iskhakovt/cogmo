import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { mock } from "vitest-mock-extended";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { profiles, scheduledTasks, users } from "../agent/store/schema.js";
import type { Database, Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { OwedEvent } from "../temporal/owed/events.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { DrizzleOwedEventStore, type OwedEventStore } from "../temporal/store/index.js";
import { assertKind, expectDefined } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import {
  createSkillCronTickerActivities,
  type SkillCronTickerDeps,
  skillCronTickerFunction,
} from "./cron-ticker.js";
import {
  DrizzleSkillStore,
  type InsertSkillParams,
  type SkillRunIdentity,
  type SkillStore,
} from "./store/index.js";
import { skills } from "./store/schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleSkillStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleSkillStore();
});

/** The identity every seeded schedule runs as. */
let runAs: SkillRunIdentity;

beforeEach(async () => {
  const [user] = await db.insert(users).values({}).returning({ id: users.id });
  const [profile] = await db
    .insert(profiles)
    .values({ userId: null, name: "default", basePrompt: "", model: "m", toolSet: [] })
    .returning({ id: profiles.id });
  runAs = { userId: expectDefined(user, "user").id, profileId: expectDefined(profile, "p").id };
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const SHA = "0123456789abcdef0123456789abcdef01234567";

async function seedScheduled(overrides: Partial<InsertSkillParams> = {}) {
  return tx((trx) =>
    store.insertSkill(trx, {
      name: overrides.name ?? "morning-brief",
      tier: "wasm",
      riskTier: "auto",
      effects: [],
      schedule: overrides.schedule ?? "0 9 * * *",
      scheduleNextRunAt: overrides.scheduleNextRunAt ?? new Date("2026-06-01T09:00:00Z"),
      scheduleRunAs: runAs,
      gitSha: SHA,
      lockfileHash: null,
      inputs: { type: "object", properties: {} },
      outputs: null,
      ...overrides,
    }),
  );
}

const owedStore = new DrizzleOwedEventStore();

const agentStore = new DrizzleAgentStore();

/** One tick's activity over `deps` and the agent store. */
function advanceDueSkillSchedules(deps: Omit<SkillCronTickerDeps, "agentStore">) {
  return createSkillCronTickerActivities({ ...deps, agentStore }).advanceDueSkillSchedules();
}

/** One tick over `deps` with the owed-event store and a relay; resolves to the fires it owed, in order. */
async function tick(deps: Omit<SkillCronTickerDeps, "agentStore" | "owedEvents" | "relay">) {
  const owed: OwedEvent[] = [];
  const relay = mock<Pick<OwedEventRelay, "wake">>();
  relay.wake.mockResolvedValue(undefined);
  const { picked } = await advanceDueSkillSchedules({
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
  return owed.filter((event) => event.name === "skills/cron.fire").map((event) => event.data);
}

describe("advanceDueSkillSchedules", () => {
  it("owes no fire when nothing is due", async () => {
    await seedScheduled({ scheduleNextRunAt: new Date("2099-01-01T00:00:00Z") });

    const events = await tick({
      runInTx: tx,
      store,
      userTimezone: "UTC",
      now: () => new Date("2026-06-01T09:00:00Z"),
    });
    expect(events).toEqual([]);
  });

  it("owes one fire per due row in next_run_at order, carrying skillId/skillName/gitSha", async () => {
    const a = await seedScheduled({
      name: "later",
      schedule: "30 8 * * *",
      scheduleNextRunAt: new Date("2026-06-01T08:30:00Z"),
    });
    const b = await seedScheduled({
      name: "earlier",
      schedule: "0 8 * * *",
      scheduleNextRunAt: new Date("2026-06-01T08:00:00Z"),
    });

    const events = await tick({
      runInTx: tx,
      store,
      userTimezone: "UTC",
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    expect(events.map((e) => e.skillId)).toEqual([b.id, a.id]);
    expect(events[0]).toEqual({
      skillId: b.id,
      gitSha: SHA,
      scheduledFor: "2026-06-01T08:00:00.000Z",
    });
    expect(JSON.stringify(events)).not.toMatch(/earlier|later/);
  });

  it("advances next_run_at to the first occurrence AFTER now() — skip-ahead, no backfill", async () => {
    // Cron fires daily at 09:00 UTC. next_run_at is 3 days in the past;
    // now() is 2026-06-04T08:00. One fire and next_run_at skips to 09:00
    // the same day (the first occurrence after now()).
    const row = await seedScheduled({
      scheduleNextRunAt: new Date("2026-06-01T09:00:00Z"),
    });

    const events = await tick({
      runInTx: tx,
      store,
      userTimezone: "UTC",
      now: () => new Date("2026-06-04T08:00:00Z"),
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.scheduledFor).toBe("2026-06-01T09:00:00.000Z");

    const after = await tx((trx) => store.getSkillById(trx, row.id));
    expect(after?.nextRunAt?.toISOString()).toBe("2026-06-04T09:00:00.000Z");
    expect(after?.lastFiredAt?.toISOString()).toBe("2026-06-01T09:00:00.000Z");
  });

  it("event scheduledFor uses the row's stale fire time, not now()", async () => {
    // Regression guard: the lateness signal lives in `scheduledFor` —
    // operators reading skill_runs match it against `created_at` to spot
    // catch-up fires. A future bug swapping row.nextRunAt for `now` here
    // would silently make every fire look on-time.
    const stale = new Date("2026-06-01T09:00:00Z");
    await seedScheduled({ scheduleNextRunAt: stale });

    const now = new Date("2026-06-04T08:00:00Z");
    const events = await tick({
      runInTx: tx,
      store,
      userTimezone: "UTC",
      now: () => now,
    });
    expect(events[0]?.scheduledFor).toBe(stale.toISOString());
    expect(events[0]?.scheduledFor).not.toBe(now.toISOString());
  });

  it("skips disabled rows even when next_run_at is in the past", async () => {
    const row = await seedScheduled({
      scheduleNextRunAt: new Date("2026-01-01T09:00:00Z"),
    });
    await tx((trx) => store.disableSkill(trx, row.id));

    const events = await tick({
      runInTx: tx,
      store,
      userTimezone: "UTC",
      now: () => new Date("2026-06-01T09:00:00Z"),
    });
    expect(events).toEqual([]);
  });

  it("honours the batchSize cap", async () => {
    await seedScheduled({
      name: "a",
      schedule: "0 1 * * *",
      scheduleNextRunAt: new Date("2026-01-01T01:00:00Z"),
    });
    await seedScheduled({
      name: "b",
      schedule: "0 2 * * *",
      scheduleNextRunAt: new Date("2026-01-01T02:00:00Z"),
    });
    await seedScheduled({
      name: "c",
      schedule: "0 3 * * *",
      scheduleNextRunAt: new Date("2026-01-01T03:00:00Z"),
    });

    const events = await tick({
      runInTx: tx,
      store,
      userTimezone: "UTC",
      now: () => new Date("2026-06-01T09:00:00Z"),
      batchSize: 2,
    });
    expect(events).toHaveLength(2);
  });

  it("throws loudly if the store yields a row with schedule=null (defense in depth)", async () => {
    // The DB CHECK + partial index reject this, so it should be unreachable.
    // A future shape drift that bypasses the store layer would otherwise
    // silently advance next_run_at to itself; the explicit throw stops that.
    const fakeStore = mock<Pick<SkillStore, "lockDueScheduledSkills" | "advanceSkillSchedule">>();
    fakeStore.lockDueScheduledSkills.mockResolvedValue([
      {
        id: "skill-malformed",
        name: "malformed",
        tier: "wasm",
        riskTier: "auto",
        effects: [],
        schedule: null,
        nextRunAt: new Date("2026-06-01T09:00:00Z"),
        runAsUserId: null,
        runAsProfileId: null,
        lastFiredAt: null,
        gitSha: SHA,
        lockfileHash: null,
        inputs: { type: "object", properties: {} },
        outputs: null,
        disabled: false,
        createdAt: new Date("2026-06-01T00:00:00Z"),
      },
    ]);

    await expect(
      tick({
        runInTx: tx,
        store: fakeStore,
        userTimezone: "UTC",
        now: () => new Date("2026-06-01T09:30:00Z"),
      }),
    ).rejects.toThrow(/invariant violated/);
    expect(fakeStore.advanceSkillSchedule).not.toHaveBeenCalled();
  });
});

describe("advanceDueSkillSchedules with a schedule it can't advance", () => {
  const NOW = new Date("2026-06-01T09:00:00Z");
  /** One tick at `now` over the real stores. */
  const tickAt = (now: Date) => tick({ runInTx: tx, store, userTimezone: "UTC", now: () => now });

  let error: MockInstance<typeof logger.error>;
  beforeEach(() => {
    error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    error.mockRestore();
  });

  it("fires the other skills, and leaves the unreadable one due", async () => {
    const broken = await seedScheduled({
      name: "broken",
      schedule: "0 25 * * *",
      scheduleNextRunAt: new Date("2026-06-01T07:00:00Z"),
    });
    const other = await seedScheduled({
      name: "other",
      schedule: "0 8 * * *",
      scheduleNextRunAt: new Date("2026-06-01T08:00:00Z"),
    });

    expect(await tickAt(NOW)).toEqual([
      { skillId: other.id, gitSha: SHA, scheduledFor: "2026-06-01T08:00:00.000Z" },
    ]);

    expect(await tx((trx) => store.getSkillById(trx, broken.id))).toMatchObject({
      nextRunAt: new Date("2026-06-01T07:00:00Z"),
      lastFiredAt: null,
    });
    expect(await tx((trx) => store.getSkillById(trx, other.id))).toMatchObject({
      nextRunAt: new Date("2026-06-02T08:00:00Z"),
    });
  });

  it("tells the owner once which schedule it is and why, however many ticks find it", async () => {
    const broken = await seedScheduled({
      name: "broken",
      schedule: "0 25 * * *",
      scheduleNextRunAt: new Date("2026-06-01T07:00:00Z"),
    });

    await tickAt(NOW);
    await tickAt(new Date("2026-06-01T09:01:00Z"));

    const notices = await tx((trx) => agentStore.listScheduledTasks(trx, runAs.userId));
    expect(notices).toEqual([
      expect.objectContaining({
        userId: runAs.userId,
        profileId: runAs.profileId,
        kind: "one_off",
        enabled: true,
        nextRunAt: NOW,
        lateness: { kind: "none" },
      }),
    ]);
    const { prompt } = expectDefined(notices[0], "notice");
    expect(prompt).toContain('The skill "broken" did not start on its schedule');
    expect(prompt).toContain('The schedule is "0 25 * * *" in the time zone "UTC"');
    expect(prompt).toMatch(/The reason: ".*25.*"/);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      { skillId: broken.id, err: expect.stringContaining("25") },
      "skill's schedule can't be used; it does not fire",
    );
  });

  it("fires the slot it was due at once its schedule can be read", async () => {
    const broken = await seedScheduled({
      schedule: "0 25 * * *",
      scheduleNextRunAt: new Date("2026-06-01T07:00:00Z"),
    });
    expect(await tickAt(NOW)).toEqual([]);

    await db.update(skills).set({ schedule: "0 7 * * *" }).where(eq(skills.id, broken.id));

    expect(await tickAt(new Date("2026-06-01T09:01:00Z"))).toEqual([
      { skillId: broken.id, gitSha: SHA, scheduledFor: "2026-06-01T07:00:00.000Z" },
    ]);
  });

  it("tells again about another registered version, and another owner", async () => {
    const broken = await seedScheduled({
      schedule: "0 25 * * *",
      scheduleNextRunAt: new Date("2026-06-01T07:00:00Z"),
    });
    await tickAt(NOW);

    await db
      .update(skills)
      .set({ gitSha: "f".repeat(40) })
      .where(eq(skills.id, broken.id));
    await tickAt(NOW);
    expect(await db.select().from(scheduledTasks)).toHaveLength(2);

    const [user] = await db.insert(users).values({}).returning({ id: users.id });
    const otherUser = expectDefined(user, "user").id;
    await db.update(skills).set({ runAsUserId: otherUser }).where(eq(skills.id, broken.id));
    await tickAt(NOW);
    expect((await db.select().from(scheduledTasks)).map((task) => task.userId).sort()).toEqual(
      [runAs.userId, runAs.userId, otherUser].sort(),
    );
  });

  it("reaches the skills due after a batch full of unreadable ones", async () => {
    const due = ["2026-06-01T06:00:00Z", "2026-06-01T07:00:00Z"];
    for (const [i, slot] of due.entries()) {
      await seedScheduled({
        name: `broken-${i}`,
        schedule: "0 25 * * *",
        scheduleNextRunAt: new Date(slot),
      });
    }
    const other = await seedScheduled({ scheduleNextRunAt: new Date("2026-06-01T08:00:00Z") });

    expect(
      await tick({ runInTx: tx, store, userTimezone: "UTC", now: () => NOW, batchSize: 1 }),
    ).toEqual([{ skillId: other.id, gitSha: SHA, scheduledFor: "2026-06-01T08:00:00.000Z" }]);
    expect(await db.select().from(scheduledTasks)).toHaveLength(2);
  });

  it("fires a slot equal to the last fired one while the schedule goes on", async () => {
    // A redeploy after the clock was set back computes the fired slot again.
    const slot = new Date("2026-06-01T08:00:00Z");
    const row = await seedScheduled({ schedule: "0 8 * * *", scheduleNextRunAt: slot });
    await db.update(skills).set({ lastFiredAt: slot }).where(eq(skills.id, row.id));

    await tickAt(NOW);

    expect(await tx((trx) => store.getSkillById(trx, row.id))).toMatchObject({
      nextRunAt: new Date("2026-06-02T08:00:00Z"),
    });
  });

  it("keeps a finished schedule finished when the server's timezone changes", async () => {
    await seedScheduled({
      schedule: "0 0 8 1 6 * 2026",
      scheduleNextRunAt: new Date("2026-06-01T08:00:00Z"),
    });
    expect(await tickAt(NOW)).toHaveLength(1);

    // 08:00 in New York is 12:00 UTC, after the slot that fired.
    const now = () => new Date("2026-06-02T09:00:00Z");
    expect(await tick({ runInTx: tx, store, userTimezone: "America/New_York", now })).toEqual([]);
  });

  it("fires only the latest of a finished schedule's missed slots", async () => {
    const row = await seedScheduled({
      schedule: "0 0 7,8 1 6 * 2026",
      scheduleNextRunAt: new Date("2026-06-01T07:00:00Z"),
    });

    expect(await tickAt(NOW)).toEqual([
      { skillId: row.id, gitSha: SHA, scheduledFor: "2026-06-01T08:00:00.000Z" },
    ]);
    expect(await tickAt(new Date("2026-06-01T09:01:00Z"))).toEqual([]);
  });

  it("reports a schedule whose date never comes, and doesn't fire it", async () => {
    await seedScheduled({
      schedule: "0 8 31 2 *",
      scheduleNextRunAt: new Date("2026-06-01T08:00:00Z"),
    });

    expect(await tickAt(NOW)).toEqual([]);

    const [notice] = await db.select().from(scheduledTasks);
    expect(expectDefined(notice, "notice").prompt).toContain("a date that never comes");
  });

  it("quotes no more than a part of a very long schedule", async () => {
    await seedScheduled({
      schedule: `0 9 ${"1,".repeat(5000)}77 * *`,
      scheduleNextRunAt: new Date("2026-06-01T07:00:00Z"),
    });

    await tickAt(NOW);

    const [notice] = await db.select().from(scheduledTasks);
    const { prompt } = expectDefined(notice, "notice");
    expect(prompt.length).toBeLessThan(4_000);
    expect(prompt).toContain('1,77 * *" (shortened)');
  });

  it("fires the last slot of a schedule that has run out once, and tells nobody", async () => {
    const spent = await seedScheduled({
      schedule: "0 0 8 1 6 * 2026",
      scheduleNextRunAt: new Date("2026-06-01T08:00:00Z"),
    });

    expect(await tickAt(NOW)).toEqual([
      { skillId: spent.id, gitSha: SHA, scheduledFor: "2026-06-01T08:00:00.000Z" },
    ]);
    // Out of the due pick, so it takes no place in a full batch.
    const other = await seedScheduled({
      name: "other",
      scheduleNextRunAt: new Date("2026-06-01T09:00:00Z"),
    });
    expect(
      await tick({ runInTx: tx, store, userTimezone: "UTC", now: () => NOW, batchSize: 1 }),
    ).toEqual([{ skillId: other.id, gitSha: SHA, scheduledFor: "2026-06-01T09:00:00.000Z" }]);

    expect(await db.select().from(scheduledTasks)).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });
});

describe("advanceDueSkillSchedules's owed fires", () => {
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
    const row = await seedScheduled({ scheduleNextRunAt: new Date("2026-06-01T08:00:00Z") });
    const deps = {
      runInTx: tx,
      store,
      owedEvents: owedStore,
      relay: relay(),
      userTimezone: "UTC",
      now: () => new Date("2026-06-01T09:00:00Z"),
    };

    // The first attempt commits and its result is lost; the retry finds the row advanced.
    await advanceDueSkillSchedules(deps);
    await advanceDueSkillSchedules(deps);

    expect(await owedRows()).toEqual([
      {
        id: `${row.id}:2026-06-01T08:00:00.000Z`,
        name: "skills/cron.fire",
        data: {
          skillId: row.id,
          gitSha: SHA,
          scheduledFor: "2026-06-01T08:00:00.000Z",
        },
      },
    ]);
  });

  it("wakes the relay once the advance has committed", async () => {
    await seedScheduled({ scheduleNextRunAt: new Date("2026-06-01T08:00:00Z") });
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

    await advanceDueSkillSchedules({
      runInTx,
      store,
      owedEvents: owedStore,
      relay: woken,
      userTimezone: "UTC",
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    expect(committedAtWake).toEqual([true]);
  });

  it("neither records nor wakes when nothing is due", async () => {
    const woken = relay();

    await advanceDueSkillSchedules({
      runInTx: tx,
      store,
      owedEvents: owedStore,
      relay: woken,
      userTimezone: "UTC",
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    expect(await owedRows()).toEqual([]);
    expect(woken.wake).not.toHaveBeenCalled();
  });

  it("rolls the advance back when the record fails", async () => {
    const row = await seedScheduled({ scheduleNextRunAt: new Date("2026-06-01T08:00:00Z") });
    const owedEvents = mock<Pick<OwedEventStore, "record">>();
    owedEvents.record.mockRejectedValue(new Error("db blip"));
    const woken = relay();

    await expect(
      advanceDueSkillSchedules({
        runInTx: tx,
        store,
        owedEvents,
        relay: woken,
        userTimezone: "UTC",
        now: () => new Date("2026-06-01T09:00:00Z"),
      }),
    ).rejects.toThrow("db blip");

    const after = await tx((trx) => store.getSkillById(trx, row.id));
    expect(after?.nextRunAt?.toISOString()).toBe("2026-06-01T08:00:00.000Z");
    expect(woken.wake).not.toHaveBeenCalled();
  });

  it("keeps the advance when a fire's id is refused, waiting for an operator", async () => {
    const row = await seedScheduled({ scheduleNextRunAt: new Date("2026-06-01T08:00:00Z") });
    const owedEvents = mock<Pick<OwedEventStore, "record">>();
    owedEvents.record.mockResolvedValue([
      { kind: "refused", eventId: `${row.id}:2026-06-01T08:00:00.000Z`, reason: "invalid_event" },
    ]);
    const woken = relay();

    await advanceDueSkillSchedules({
      runInTx: tx,
      store,
      owedEvents,
      relay: woken,
      userTimezone: "UTC",
      now: () => new Date("2026-06-01T09:00:00Z"),
    });

    const after = await tx((trx) => store.getSkillById(trx, row.id));
    expect(after?.nextRunAt?.toISOString()).toBe("2026-06-02T09:00:00.000Z");
    expect(woken.wake).toHaveBeenCalledOnce();
  });

  it("logs a refused fire once, after the commit, when the transaction is retried", async () => {
    const row = await seedScheduled({ scheduleNextRunAt: new Date("2026-06-01T08:00:00Z") });
    const eventId = `${row.id}:2026-06-01T08:00:00.000Z`;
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
      await advanceDueSkillSchedules({
        runInTx,
        store,
        owedEvents,
        relay: relay(),
        userTimezone: "UTC",
        now: () => new Date("2026-06-01T09:00:00Z"),
      });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { eventId, reason: "invalid_event" },
        "owed skill cron fire is refused",
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("skillCronTickerFunction", () => {
  it("is a cron alone, every minute", () => {
    expect(skillCronTickerFunction).toMatchObject({
      id: "skill-cron-ticker",
      workflowType: "skillCronTickerWorkflow",
      trigger: null,
      lane: null,
      cron: { schedule: "* * * * *", paused: false },
    });
  });
});
