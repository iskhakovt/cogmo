import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleProfileStore } from "./profiles.js";
import { DrizzleScheduledTaskStore, type Lateness, type ScheduledTask } from "./scheduled-tasks.js";
import { schedules } from "./schema.js";
import { DrizzleUserStore } from "./users.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleScheduledTaskStore();
const userStore = new DrizzleUserStore();
const profileStore = new DrizzleProfileStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

async function seed(): Promise<{ userId: string; profileId: string }> {
  const userId = (await tx((trx) => userStore.createUser(trx))).id;
  // Profile is user-scoped so two seed() calls in the same test don't
  // collide on uq_profiles_user_name (nullsNotDistinct = true would
  // reject two org profiles named "test").
  const profileId = (
    await tx((trx) =>
      profileStore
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

const NEXT_OCCURRENCE: Lateness = { kind: "next_occurrence" };
const NO_CUTOFF: Lateness = { kind: "none" };

function recurringParams(
  userId: string,
  profileId: string,
  overrides: Partial<{ nextRunAt: Date; enabled: boolean; cron: string }> = {},
) {
  return {
    userId,
    profileId,
    kind: "recurring" as const,
    cron: overrides.cron ?? "0 9 * * *",
    timezone: "Europe/London",
    prompt: "morning briefing",
    nextRunAt: overrides.nextRunAt ?? new Date("2026-06-01T08:00:00Z"),
    enabled: overrides.enabled ?? true,
    lateness: NEXT_OCCURRENCE,
    origin: { kind: "unclassed" } as const,
    source: "wizard" as const,
  };
}

function oneOffParams(userId: string, profileId: string, nextRunAt: Date) {
  return {
    userId,
    profileId,
    kind: "one_off" as const,
    cron: null,
    timezone: "UTC",
    prompt: "once",
    nextRunAt,
    enabled: true,
    lateness: NO_CUTOFF,
    origin: { kind: "unclassed" } as const,
    source: "agent" as const,
  };
}

// Drizzle wraps the inner DB error in "Failed query: ..." and stashes the
// underlying PG/PGlite error on `cause`. Concatenate the chain so we can
// assert against the constraint name from PGlite without depending on
// Drizzle's wrapping format.
function flattenErrorChain(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  while (cur instanceof Error) {
    parts.push(cur.message);
    cur = cur.cause;
  }
  return parts.join(" | ");
}

describe("DrizzleScheduledTaskStore", () => {
  it("creates a recurring task and round-trips every column", async () => {
    const { userId, profileId } = await seed();
    const created = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId)),
    );

    expect(created).toMatchObject({
      userId,
      profileId,
      kind: "recurring",
      cron: "0 9 * * *",
      timezone: "Europe/London",
      prompt: "morning briefing",
      enabled: true,
      lateness: { kind: "next_occurrence" },
      origin: { kind: "unclassed" } as const,
      source: "wizard",
      lastRunAt: null,
    });
    expect(created.scheduleId).not.toBe(created.id);
    expect(created.id).toBeDefined();
    expect(created.nextRunAt.toISOString()).toBe("2026-06-01T08:00:00.000Z");

    const fetched = await tx((trx) => store.getScheduledTask(trx, created.id));
    expect(fetched).toEqual(created);
  });

  it("creates a one-off task with null cron", async () => {
    const { userId, profileId } = await seed();
    const created = await tx((trx) =>
      store.createScheduledTask(trx, {
        userId,
        profileId,
        kind: "one_off",
        cron: null,
        timezone: "UTC",
        prompt: "remind me",
        nextRunAt: new Date("2026-07-04T12:00:00Z"),
        enabled: true,
        lateness: { kind: "none" },
        origin: { kind: "unclassed" } as const,
        source: "agent",
      }),
    );
    expect(created.kind).toBe("one_off");
    expect(created.cron).toBeNull();
  });

  it("rejects recurring rows without a cron at the DB layer", async () => {
    const { userId, profileId } = await seed();
    const err = await tx((trx) =>
      store.createScheduledTask(trx, {
        ...recurringParams(userId, profileId),
        cron: null,
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(flattenErrorChain(err)).toMatch(/chk_schedules_cron/);
  });

  it("rejects one-off rows with a cron at the DB layer", async () => {
    const { userId, profileId } = await seed();
    const err = await tx((trx) =>
      store.createScheduledTask(trx, {
        userId,
        profileId,
        kind: "one_off",
        cron: "0 9 * * *",
        timezone: "UTC",
        prompt: "x",
        nextRunAt: new Date(),
        enabled: true,
        lateness: { kind: "none" },
        origin: { kind: "unclassed" } as const,
        source: "manual",
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(flattenErrorChain(err)).toMatch(/chk_schedules_cron/);
  });

  it("round-trips a grace lateness, and refuses a next_occurrence one on a one-off", async () => {
    const { userId, profileId } = await seed();
    const grace = await tx((trx) =>
      store.createScheduledTask(trx, {
        ...oneOffParams(userId, profileId, new Date("2026-07-04T12:00:00Z")),
        lateness: { kind: "grace", seconds: 1800 },
      }),
    );
    expect((await tx((trx) => store.getScheduledTask(trx, grace.id)))?.lateness).toEqual({
      kind: "grace",
      seconds: 1800,
    });

    const err = await tx((trx) =>
      store.createScheduledTask(trx, {
        ...oneOffParams(userId, profileId, new Date("2026-07-04T12:00:00Z")),
        lateness: { kind: "next_occurrence" },
      }),
    ).catch((e: unknown) => e);
    expect(flattenErrorChain(err)).toMatch(/chk_schedules_lateness/);
  });

  it("refuses a grace outside five minutes to a year at the store boundary", async () => {
    const { userId, profileId } = await seed();
    for (const seconds of [299, 31_536_001, 600.5]) {
      await expect(
        tx((trx) =>
          store.createScheduledTask(trx, {
            ...recurringParams(userId, profileId),
            lateness: { kind: "grace", seconds },
          }),
        ),
      ).rejects.toThrow();
    }
  });

  it("returns undefined for an unknown id", async () => {
    expect(
      await tx((trx) => store.getScheduledTask(trx, "00000000-0000-7000-8000-000000000000")),
    ).toBeUndefined();
  });

  it("lists tasks for a user newest-first and excludes other users", async () => {
    const a = await seed();
    const b = await seed();
    const t1 = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(a.userId, a.profileId, { cron: "0 9 * * *" })),
    );
    const t2 = await tx((trx) =>
      store.createScheduledTask(
        trx,
        recurringParams(a.userId, a.profileId, { cron: "0 10 * * *" }),
      ),
    );
    await tx((trx) => store.createScheduledTask(trx, recurringParams(b.userId, b.profileId)));

    const rows = await tx((trx) => store.listScheduledTasks(trx, a.userId));
    expect(rows.map((r: ScheduledTask) => r.id)).toEqual([t2.id, t1.id]);
  });

  it("includeDisabled=false hides disabled rows", async () => {
    const { userId, profileId } = await seed();
    const enabled = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId, { cron: "0 9 * * *" })),
    );
    const disabled = await tx((trx) =>
      store.createScheduledTask(
        trx,
        recurringParams(userId, profileId, { cron: "0 10 * * *", enabled: false }),
      ),
    );

    const all = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(all.map((r) => r.id).sort()).toEqual([enabled.id, disabled.id].sort());

    const onlyEnabled = await tx((trx) =>
      store.listScheduledTasks(trx, userId, { includeDisabled: false }),
    );
    expect(onlyEnabled.map((r) => r.id)).toEqual([enabled.id]);
  });

  it("lockDueScheduledTasks returns only enabled, due rows in next_run_at order, respecting limit", async () => {
    const { userId, profileId } = await seed();
    const past1 = await tx((trx) =>
      store.createScheduledTask(
        trx,
        recurringParams(userId, profileId, { nextRunAt: new Date("2026-01-01T00:00:00Z") }),
      ),
    );
    const past2 = await tx((trx) =>
      store.createScheduledTask(
        trx,
        recurringParams(userId, profileId, { nextRunAt: new Date("2026-02-01T00:00:00Z") }),
      ),
    );
    const future = await tx((trx) =>
      store.createScheduledTask(
        trx,
        recurringParams(userId, profileId, { nextRunAt: new Date("2099-01-01T00:00:00Z") }),
      ),
    );
    const disabledPast = await tx((trx) =>
      store.createScheduledTask(
        trx,
        recurringParams(userId, profileId, {
          nextRunAt: new Date("2026-01-01T00:00:00Z"),
          enabled: false,
        }),
      ),
    );

    const due = await tx((trx) =>
      store.lockDueScheduledTasks(trx, { now: new Date("2026-03-01T00:00:00Z"), limit: 10 }),
    );
    expect(due.map((r) => r.id)).toEqual([past1.id, past2.id]);
    expect(due.some((r) => r.id === future.id)).toBe(false);
    expect(due.some((r) => r.id === disabledPast.id)).toBe(false);

    const limited = await tx((trx) =>
      store.lockDueScheduledTasks(trx, { now: new Date("2026-03-01T00:00:00Z"), limit: 1 }),
    );
    expect(limited.map((r) => r.id)).toEqual([past1.id]);
  });

  it("advanceSchedule updates timestamps and optionally disables", async () => {
    const { userId, profileId } = await seed();
    const created = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId)),
    );
    const lastRunAt = new Date("2026-06-01T08:00:00Z");
    const nextRunAt = new Date("2026-06-02T08:00:00Z");

    await tx((trx) => store.advanceSchedule(trx, created.scheduleId, { lastRunAt, nextRunAt }));
    const advanced = await tx((trx) => store.getScheduledTask(trx, created.id));
    expect(advanced?.lastRunAt?.toISOString()).toBe(lastRunAt.toISOString());
    expect(advanced?.nextRunAt.toISOString()).toBe(nextRunAt.toISOString());
    expect(advanced?.enabled).toBe(true);

    await tx((trx) =>
      store.advanceSchedule(trx, created.scheduleId, {
        lastRunAt: nextRunAt,
        nextRunAt,
        disable: true,
      }),
    );
    const disabled = await tx((trx) => store.getScheduledTask(trx, created.id));
    expect(disabled?.enabled).toBe(false);
  });

  it("disableScheduledTask and enableScheduledTask flip the flag, each idempotent", async () => {
    const { userId, profileId } = await seed();
    const created = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId)),
    );

    await tx((trx) => store.disableScheduledTask(trx, created.id));
    await tx((trx) => store.disableScheduledTask(trx, created.id));
    expect((await tx((trx) => store.getScheduledTask(trx, created.id)))?.enabled).toBe(false);

    expect(await tx((trx) => store.enableScheduledTask(trx, created.id))).toEqual({
      kind: "enabled",
    });
    expect(await tx((trx) => store.enableScheduledTask(trx, created.id))).toEqual({
      kind: "enabled",
    });
    expect((await tx((trx) => store.getScheduledTask(trx, created.id)))?.enabled).toBe(true);
  });

  it("disableScheduledTask on an unknown id is a no-op; enableScheduledTask reports not_found", async () => {
    const unknown = "00000000-0000-7000-8000-000000000000";
    await expect(tx((trx) => store.disableScheduledTask(trx, unknown))).resolves.toBeUndefined();
    expect(await tx((trx) => store.enableScheduledTask(trx, unknown))).toEqual({
      kind: "not_found",
    });
  });

  it("refuses to enable a one-off that has fired, and enables one that has not", async () => {
    const { userId, profileId } = await seed();
    const slot = new Date("2026-06-01T09:00:00Z");
    const fired = await tx((trx) =>
      store.createScheduledTask(trx, oneOffParams(userId, profileId, slot)),
    );
    const unfired = await tx((trx) =>
      store.createScheduledTask(trx, oneOffParams(userId, profileId, slot)),
    );
    await tx((trx) =>
      store.advanceSchedule(trx, fired.scheduleId, {
        lastRunAt: slot,
        nextRunAt: slot,
        disable: true,
      }),
    );
    await tx((trx) => store.disableScheduledTask(trx, unfired.id));

    expect(await tx((trx) => store.enableScheduledTask(trx, fired.id))).toEqual({
      kind: "already_fired",
    });
    expect((await tx((trx) => store.getScheduledTask(trx, fired.id)))?.enabled).toBe(false);
    expect(await tx((trx) => store.enableScheduledTask(trx, unfired.id))).toEqual({
      kind: "enabled",
    });
  });

  it("lockDueScheduledTasks never picks a one-off that has fired, even enabled", async () => {
    const { userId, profileId } = await seed();
    const slot = new Date("2026-06-01T09:00:00Z");
    const fired = await tx((trx) =>
      store.createScheduledTask(trx, oneOffParams(userId, profileId, slot)),
    );
    const unfired = await tx((trx) =>
      store.createScheduledTask(trx, oneOffParams(userId, profileId, slot)),
    );
    // A fired one-off left enabled: the state the migration disables.
    await tx((trx) =>
      store.advanceSchedule(trx, fired.scheduleId, { lastRunAt: slot, nextRunAt: slot }),
    );

    const due = await tx((trx) =>
      store.lockDueScheduledTasks(trx, { now: new Date("2026-06-02T00:00:00Z"), limit: 10 }),
    );
    expect(due.map((row) => row.id)).toEqual([unfired.id]);
  });

  it("lockDueScheduledTasks never picks a recurring task whose cursor is the slot it fired, even enabled", async () => {
    const { userId, profileId } = await seed();
    const slot = new Date("2026-06-01T08:00:00Z");
    const exhausted = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId, { nextRunAt: slot })),
    );
    const advanced = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId, { nextRunAt: slot })),
    );
    // Disabled at its final slot, then enabled outside the enable's refusal.
    await tx((trx) =>
      store.advanceSchedule(trx, exhausted.scheduleId, { lastRunAt: slot, nextRunAt: slot }),
    );
    await tx((trx) =>
      store.advanceSchedule(trx, advanced.scheduleId, {
        lastRunAt: new Date("2026-05-31T08:00:00Z"),
        nextRunAt: slot,
      }),
    );

    const due = await tx((trx) =>
      store.lockDueScheduledTasks(trx, { now: new Date("2026-06-02T00:00:00Z"), limit: 10 }),
    );
    expect(due.map((row) => row.id)).toEqual([advanced.id]);
  });

  it("lockScheduledTask returns the row, undefined for an unknown id", async () => {
    const { userId, profileId } = await seed();
    const created = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId)),
    );
    expect((await tx((trx) => store.lockScheduledTask(trx, created.id)))?.id).toBe(created.id);
    expect(
      await tx((trx) => store.lockScheduledTask(trx, "00000000-0000-7000-8000-000000000000")),
    ).toBeUndefined();
  });

  it("setLastDispatchedFor records the slot; a new task has none", async () => {
    const { userId, profileId } = await seed();
    const created = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId)),
    );
    expect(created.lastDispatchedFor).toBeNull();
    const slot = new Date("2026-06-01T09:00:00Z");
    await tx((trx) => store.setLastDispatchedFor(trx, created.scheduleId, slot));
    expect((await tx((trx) => store.getScheduledTask(trx, created.id)))?.lastDispatchedFor).toEqual(
      slot,
    );
  });

  it("advanceSchedule on an unknown id is a no-op (no throw)", async () => {
    // Contract: the ticker may pick a row, then concurrent psql /
    // admin code deletes it before advance commits. Advance must
    // silently no-op rather than throw, so a row-deletion race
    // doesn't poison the whole ticker batch.
    await expect(
      tx((trx) =>
        store.advanceSchedule(trx, "00000000-0000-7000-8000-000000000000", {
          lastRunAt: new Date(),
          nextRunAt: new Date(),
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("createScheduledTask rejects an unknown profile_id via FK", async () => {
    const { userId } = await seed();
    const err = await tx((trx) =>
      store.createScheduledTask(trx, {
        userId,
        profileId: "00000000-0000-7000-8000-000000000000",
        kind: "recurring",
        cron: "0 9 * * *",
        timezone: "UTC",
        prompt: "x",
        nextRunAt: new Date(),
        enabled: true,
        lateness: { kind: "next_occurrence" },
        origin: { kind: "unclassed" } as const,
        source: "agent",
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(flattenErrorChain(err)).toMatch(/scheduled_tasks_profile_id_profiles_id_fk/);
  });

  it("createScheduledTask rejects an unknown user_id via FK", async () => {
    const { profileId } = await seed();
    const err = await tx((trx) =>
      store.createScheduledTask(trx, {
        userId: "00000000-0000-7000-8000-000000000000",
        profileId,
        kind: "recurring",
        cron: "0 9 * * *",
        timezone: "UTC",
        prompt: "x",
        nextRunAt: new Date(),
        enabled: true,
        lateness: { kind: "next_occurrence" },
        origin: { kind: "unclassed" } as const,
        source: "agent",
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(flattenErrorChain(err)).toMatch(/scheduled_tasks_user_id_users_id_fk/);
  });

  it("deleteScheduledTask removes the row and is idempotent", async () => {
    const { userId, profileId } = await seed();
    const created = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId)),
    );

    await tx((trx) => store.deleteScheduledTask(trx, created.id));
    expect(await tx((trx) => store.getScheduledTask(trx, created.id))).toBeUndefined();
    expect(await db.select().from(schedules)).toEqual([]);

    await expect(tx((trx) => store.deleteScheduledTask(trx, created.id))).resolves.toBeUndefined();
  });

  it("countScheduledTasks returns 0 for a user with no tasks", async () => {
    const { userId } = await seed();
    expect(await tx((trx) => store.countScheduledTasks(trx, userId))).toBe(0);
  });

  it("countScheduledTasks counts all rows including disabled (matches cap-scope contract)", async () => {
    const { userId, profileId } = await seed();
    await tx((trx) => store.createScheduledTask(trx, recurringParams(userId, profileId)));
    await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId, { cron: "0 10 * * *" })),
    );
    const disabled = await tx((trx) =>
      store.createScheduledTask(trx, recurringParams(userId, profileId, { cron: "0 11 * * *" })),
    );
    await tx((trx) => store.disableScheduledTask(trx, disabled.id));

    // Disabled row counted — no graveyard bypass.
    expect(await tx((trx) => store.countScheduledTasks(trx, userId))).toBe(3);
  });

  it("createOrRecoverScheduledTask recovers the key's task and leaves no second schedule", async () => {
    const { userId, profileId } = await seed();
    const create = (cron: string) =>
      tx((trx) =>
        store.createOrRecoverScheduledTask(trx, {
          ...recurringParams(userId, profileId, { cron }),
          idempotencyKey: "call:1",
        }),
      );
    const first = await create("0 9 * * *");

    expect(await create("0 10 * * *")).toEqual({ kind: "recovered", row: first.row });
    expect((await db.select().from(schedules)).map((row) => row.id)).toEqual([
      first.row.scheduleId,
    ]);
  });

  it("countScheduledTasks leaves out the messages about unreadable schedules", async () => {
    const { userId, profileId } = await seed();
    const params = { ...recurringParams(userId, profileId), kind: "one_off" as const, cron: null };
    const lateness = { kind: "none" as const };
    await tx((trx) =>
      store.createOrRecoverScheduledTask(trx, {
        ...params,
        lateness,
        idempotencyKey: "unreadable-schedule:skill:s:sha",
      }),
    );
    await tx((trx) =>
      store.createOrRecoverScheduledTask(trx, { ...params, lateness, idempotencyKey: "call:1" }),
    );

    expect(await tx((trx) => store.countScheduledTasks(trx, userId))).toBe(1);
  });

  it("countScheduledTasks scopes to the user — does not see other users' rows", async () => {
    const a = await seed();
    const b = await seed();
    await tx((trx) => store.createScheduledTask(trx, recurringParams(a.userId, a.profileId)));
    await tx((trx) => store.createScheduledTask(trx, recurringParams(b.userId, b.profileId)));
    await tx((trx) =>
      store.createScheduledTask(
        trx,
        recurringParams(b.userId, b.profileId, { cron: "0 10 * * *" }),
      ),
    );

    expect(await tx((trx) => store.countScheduledTasks(trx, a.userId))).toBe(1);
    expect(await tx((trx) => store.countScheduledTasks(trx, b.userId))).toBe(2);
  });
});
