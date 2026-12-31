import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleProfileStore } from "./profiles.js";
import { DrizzleScheduleFireStore, type ScheduleFire } from "./schedule-fires.js";
import { DrizzleScheduledTaskStore } from "./scheduled-tasks.js";
import { scheduleFires } from "./schema.js";
import { DrizzleUserStore } from "./users.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const fires = new DrizzleScheduleFireStore();
const tasks = new DrizzleScheduledTaskStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const SLOT = new Date("2026-06-01T09:00:00Z");
const NOW = new Date("2026-06-01T09:01:00Z");

async function seedTask() {
  const userId = (await tx((trx) => new DrizzleUserStore().createUser(trx))).id;
  const profileId = (
    await tx((trx) =>
      new DrizzleProfileStore()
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
    tasks.createScheduledTask(trx, {
      userId,
      profileId,
      kind: "recurring",
      cron: "0 9 * * *",
      timezone: "UTC",
      prompt: "p",
      nextRunAt: SLOT,
      enabled: true,
      lateness: { kind: "next_occurrence" },
      origin: { kind: "unclassed" },
      source: "wizard",
    }),
  );
  return task;
}

async function insert(scheduleId: string, scheduledFor: Date, expiresAt: Date | null) {
  return tx((trx) =>
    fires.insertOrRecoverFire(trx, {
      scheduleId,
      scheduledFor,
      missedSlots: 0,
      expiresAt,
      initial: { status: "owed" },
    }),
  );
}

async function get(id: string): Promise<ScheduleFire> {
  return expectDefined(await tx((trx) => fires.getFire(trx, id)), "fire");
}

describe("DrizzleScheduleFireStore", () => {
  it("inserts an owed fire once and recovers the committed row on the same slot", async () => {
    const { scheduleId } = await seedTask();
    const first = await insert(scheduleId, SLOT, null);
    expect(first.kind).toBe("inserted");
    expect(first.fire).toMatchObject({
      scheduleId,
      scheduledFor: SLOT,
      status: "owed",
      missedSlots: 0,
    });

    await tx((trx) => fires.claimFire(trx, first.fire.id, NOW));
    const again = await insert(scheduleId, SLOT, null);
    expect(again.kind).toBe("recovered");
    expect(again.fire).toMatchObject({ id: first.fire.id, status: "dispatched", resolvedAt: NOW });

    const rows = await db.select().from(scheduleFires);
    expect(rows).toHaveLength(1);
  });

  it("inserts a slot born past its deadline as skipped expired, resolved at the tick", async () => {
    const { scheduleId } = await seedTask();
    const written = await tx((trx) =>
      fires.insertOrRecoverFire(trx, {
        scheduleId,
        scheduledFor: SLOT,
        missedSlots: 2,
        expiresAt: NOW,
        initial: { status: "expired", resolvedAt: NOW },
      }),
    );
    expect(written).toEqual({
      kind: "inserted",
      fire: expect.objectContaining({
        status: "skipped",
        skipReason: "expired",
        resolvedAt: NOW,
        missedSlots: 2,
        expiresAt: NOW,
      }),
    });
  });

  it("finds a fire by its slot", async () => {
    const { scheduleId } = await seedTask();
    const { fire } = await insert(scheduleId, SLOT, null);
    expect((await tx((trx) => fires.findFire(trx, scheduleId, SLOT)))?.id).toBe(fire.id);
    expect(
      await tx((trx) => fires.findFire(trx, scheduleId, new Date("2026-06-02T09:00:00Z"))),
    ).toBeUndefined();
  });

  it("claims an owed fire, and matches no row from dispatched or skipped", async () => {
    const { scheduleId } = await seedTask();
    const owed = await insert(scheduleId, SLOT, null);
    const skipped = await insert(scheduleId, new Date("2026-06-02T09:00:00Z"), null);
    await tx((trx) =>
      fires.skipFire(trx, skipped.fire.id, { reason: "discarded", resolvedAt: NOW }),
    );

    expect(await tx((trx) => fires.claimFire(trx, owed.fire.id, NOW))).toEqual({
      kind: "transitioned",
    });
    expect(await get(owed.fire.id)).toMatchObject({ status: "dispatched", resolvedAt: NOW });
    expect(await tx((trx) => fires.claimFire(trx, owed.fire.id, NOW))).toEqual({ kind: "stale" });
    expect(await tx((trx) => fires.claimFire(trx, skipped.fire.id, NOW))).toEqual({
      kind: "stale",
    });
    expect(await get(skipped.fire.id)).toMatchObject({
      status: "skipped",
      skipReason: "discarded",
    });
  });

  it("skips an owed fire with its reason, and matches no row from dispatched or skipped", async () => {
    const { scheduleId } = await seedTask();
    const owed = await insert(scheduleId, SLOT, null);
    const dispatched = await insert(scheduleId, new Date("2026-06-02T09:00:00Z"), null);
    await tx((trx) => fires.claimFire(trx, dispatched.fire.id, NOW));

    expect(
      await tx((trx) =>
        fires.skipFire(trx, owed.fire.id, { reason: "no_reachable_channel", resolvedAt: NOW }),
      ),
    ).toEqual({ kind: "transitioned" });
    expect(await get(owed.fire.id)).toMatchObject({
      status: "skipped",
      skipReason: "no_reachable_channel",
      resolvedAt: NOW,
    });
    expect(
      await tx((trx) =>
        fires.skipFire(trx, owed.fire.id, { reason: "discarded", resolvedAt: NOW }),
      ),
    ).toEqual({ kind: "stale" });
    expect(
      await tx((trx) =>
        fires.skipFire(trx, dispatched.fire.id, { reason: "discarded", resolvedAt: NOW }),
      ),
    ).toEqual({ kind: "stale" });
    expect(await get(owed.fire.id)).toMatchObject({ skipReason: "no_reachable_channel" });
    expect((await get(dispatched.fire.id)).status).toBe("dispatched");
  });

  it.each([
    ["an owed fire with a resolution", sql`'owed', NULL, now()`],
    ["a dispatched fire with no resolution", sql`'dispatched', NULL, NULL`],
    ["a dispatched fire with a skip reason", sql`'dispatched', 'expired', now()`],
    ["a skipped fire with no reason", sql`'skipped', NULL, now()`],
    ["a skipped fire with no resolution", sql`'skipped', 'expired', NULL`],
  ])("the CHECKs refuse %s", async (_label, values) => {
    const { scheduleId } = await seedTask();
    await expect(
      db.execute(
        sql`INSERT INTO schedule_fires (schedule_id, scheduled_for, missed_slots, status, skip_reason, resolved_at) VALUES (${scheduleId}, now(), 0, ${values})`,
      ),
    ).rejects.toThrow();
  });

  it("the CHECK bounds missed_slots to 0..1000", async () => {
    const { scheduleId } = await seedTask();
    for (const missedSlots of [-1, 1001]) {
      await expect(
        tx((trx) =>
          fires.insertOrRecoverFire(trx, {
            scheduleId,
            scheduledFor: SLOT,
            missedSlots,
            expiresAt: null,
            initial: { status: "owed" },
          }),
        ),
      ).rejects.toThrow();
    }
    await expect(
      tx((trx) =>
        fires.insertOrRecoverFire(trx, {
          scheduleId,
          scheduledFor: SLOT,
          missedSlots: 1000,
          expiresAt: null,
          initial: { status: "owed" },
        }),
      ),
    ).resolves.toMatchObject({ kind: "inserted" });
  });

  it("deleting the task removes its fires", async () => {
    const { id, scheduleId } = await seedTask();
    const { fire } = await insert(scheduleId, SLOT, null);
    await tx((trx) => tasks.deleteScheduledTask(trx, id));
    expect(await tx((trx) => fires.getFire(trx, fire.id))).toBeUndefined();
  });

  it("expires owed fires at or past their deadline only, up to its limit", async () => {
    const { scheduleId } = await seedTask();
    const atNow = await insert(scheduleId, new Date("2026-06-01T01:00:00Z"), NOW);
    const before = await insert(
      scheduleId,
      new Date("2026-06-01T02:00:00Z"),
      new Date(NOW.getTime() - 1),
    );
    const after = await insert(
      scheduleId,
      new Date("2026-06-01T03:00:00Z"),
      new Date(NOW.getTime() + 1),
    );
    const noCutoff = await insert(scheduleId, new Date("2026-06-01T04:00:00Z"), null);
    const claimed = await insert(scheduleId, new Date("2026-06-01T05:00:00Z"), NOW);
    await tx((trx) => fires.claimFire(trx, claimed.fire.id, NOW));

    expect(await tx((trx) => fires.expireOwedFires(trx, { now: NOW, limit: 1 }))).toBe(1);
    expect(await tx((trx) => fires.expireOwedFires(trx, { now: NOW, limit: 10 }))).toBe(1);
    expect(await tx((trx) => fires.expireOwedFires(trx, { now: NOW, limit: 10 }))).toBe(0);

    for (const { fire } of [atNow, before]) {
      expect(await get(fire.id)).toMatchObject({
        status: "skipped",
        skipReason: "expired",
        resolvedAt: NOW,
      });
    }
    expect((await get(after.fire.id)).status).toBe("owed");
    expect((await get(noCutoff.fire.id)).status).toBe("owed");
    expect((await get(claimed.fire.id)).status).toBe("dispatched");
  });

  it("prunes resolved fires older than the cutoff, leaves owed ones, and stops at its limit", async () => {
    const { scheduleId } = await seedTask();
    const old = new Date("2026-05-01T00:00:00Z");
    const cutoff = new Date("2026-05-02T00:00:00Z");
    const ids: string[] = [];
    for (const hour of [1, 2, 3]) {
      const { fire } = await insert(scheduleId, new Date(`2026-04-30T0${hour}:00:00Z`), null);
      await tx((trx) => fires.claimFire(trx, fire.id, old));
      ids.push(fire.id);
    }
    const recent = await insert(scheduleId, new Date("2026-05-03T00:00:00Z"), null);
    await tx((trx) => fires.claimFire(trx, recent.fire.id, new Date("2026-05-03T00:00:00Z")));
    const owed = await insert(scheduleId, new Date("2026-04-29T00:00:00Z"), null);

    expect(
      await tx((trx) => fires.pruneResolvedFires(trx, { resolvedBefore: cutoff, limit: 2 })),
    ).toBe(2);
    expect(
      await tx((trx) => fires.pruneResolvedFires(trx, { resolvedBefore: cutoff, limit: 2 })),
    ).toBe(1);
    expect(
      await tx((trx) => fires.pruneResolvedFires(trx, { resolvedBefore: cutoff, limit: 2 })),
    ).toBe(0);

    const left = (await db.select().from(scheduleFires)).map((row) => row.id).sort();
    expect(left).toEqual([recent.fire.id, owed.fire.id].sort());
  });

  it("reports the oldest owed fire's creation, null when none is owed", async () => {
    const { scheduleId } = await seedTask();
    expect(await tx((trx) => fires.oldestOwedFireAt(trx))).toBeNull();
    const first = await insert(scheduleId, new Date("2026-06-01T01:00:00Z"), null);
    await insert(scheduleId, new Date("2026-06-01T02:00:00Z"), null);
    expect(await tx((trx) => fires.oldestOwedFireAt(trx))).toEqual(first.fire.createdAt);
    await tx((trx) => fires.claimFire(trx, first.fire.id, NOW));
    const after = await tx((trx) => fires.oldestOwedFireAt(trx));
    expect(after?.getTime()).toBeGreaterThanOrEqual(first.fire.createdAt.getTime());
  });

  it("inspects owed fires and the fires skipped since the window opened", async () => {
    const { scheduleId } = await seedTask();
    const owed = await insert(scheduleId, new Date("2026-06-01T01:00:00Z"), null);
    const recentSkip = await insert(scheduleId, new Date("2026-06-01T02:00:00Z"), null);
    const oldSkip = await insert(scheduleId, new Date("2026-06-01T03:00:00Z"), null);
    const dispatched = await insert(scheduleId, new Date("2026-06-01T04:00:00Z"), null);
    await tx((trx) =>
      fires.skipFire(trx, recentSkip.fire.id, { reason: "superseded", resolvedAt: NOW }),
    );
    await tx((trx) =>
      fires.skipFire(trx, oldSkip.fire.id, {
        reason: "discarded",
        resolvedAt: new Date("2026-05-01T00:00:00Z"),
      }),
    );
    await tx((trx) => fires.claimFire(trx, dispatched.fire.id, NOW));

    const view = await tx((trx) =>
      fires.inspectFires(trx, { skippedSince: new Date("2026-05-31T09:01:00Z") }),
    );
    expect(view.owed.map((fire) => fire.id)).toEqual([owed.fire.id]);
    expect(view.skipped.map((fire) => [fire.id, fire.skipReason])).toEqual([
      [recentSkip.fire.id, "superseded"],
    ]);
  });
});
