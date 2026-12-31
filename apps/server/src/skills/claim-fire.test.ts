import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { scheduleFires, schedules } from "../agent/store/schema.js";
import type { Database, Transactor } from "../db/index.js";
import { seedConversation } from "../test/agent-store-fixtures.js";
import { assertKind } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { SKILL_SHA, seedScheduledSkill, seedSkillFire } from "../test/skill-fires.js";
import { claimSkillFire, skipKeyedFire } from "./claim-fire.js";
import { startRun } from "./invoke/start-run.js";
import { DrizzleSkillStore, type SkillRow, type SkillRunIdentity } from "./store/index.js";
import { skillRuns, skills } from "./store/schema.js";

const SLOT = new Date("2026-06-01T09:00:00Z");
const EARLIER = new Date("2026-05-31T09:00:00Z");
const NOW = new Date("2026-06-01T09:00:30Z");

const store = new DrizzleSkillStore();
const agentStore = new DrizzleAgentStore();
const deps = { store, agentStore, clock: () => NOW };

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let runAs: SkillRunIdentity;
let skill: SkillRow;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  const { userId, profileId } = await seedConversation(tx);
  runAs = { userId, profileId };
  skill = await seedScheduledSkill(tx, runAs);
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const claim = (scheduledFor = SLOT, fireId?: string) =>
  tx((trx) =>
    claimSkillFire(
      trx,
      deps,
      { skillId: skill.id, scheduledFor, fireId },
      { gitSha: SKILL_SHA, runAs },
    ),
  );

/** A keyed start of the slot's run, as the runner makes it. */
const start = (runInTx: Transactor = tx) =>
  startRun(
    { store, runInTx },
    {
      skillId: skill.id,
      trigger: "cron",
      inputs: {},
      gitSha: SKILL_SHA,
      runAs,
      idempotencyKey: "key",
      claim: (trx, prepared) =>
        claimSkillFire(trx, deps, { skillId: skill.id, scheduledFor: SLOT }, prepared),
    },
  );

const skip = (fireId?: string) =>
  tx((trx) =>
    skipKeyedFire(
      trx,
      deps,
      { skillId: skill.id, scheduledFor: SLOT, fireId },
      {
        skillId: skill.id,
        trigger: "cron",
        inputs: {},
        idempotencyKey: "key",
        skipReason: "handler_failed",
        message: "handler_failed",
        finishedAt: NOW,
      },
    ),
  );

const fires = () => db.select().from(scheduleFires);
const lastDispatchedFor = async () =>
  (await db.select().from(schedules))[0]?.lastDispatchedFor ?? null;

describe("claimSkillFire", () => {
  it("dispatches an owed fire and raises the highest dispatched slot", async () => {
    await seedSkillFire(tx, skill, SLOT, new Date("2026-06-02T09:00:00Z"));

    expect(await claim()).toEqual({ kind: "claimed" });

    expect(await fires()).toMatchObject([{ status: "dispatched", resolvedAt: NOW }]);
    expect(await lastDispatchedFor()).toEqual(SLOT);
  });

  it("skips a fire past its deadline as expired", async () => {
    await seedSkillFire(tx, skill, SLOT, NOW);

    expect(await claim()).toEqual({ kind: "skipped", reason: "expired" });

    expect(await fires()).toMatchObject([{ status: "skipped", skipReason: "expired" }]);
    expect(await lastDispatchedFor()).toBeNull();
  });

  it("skips a fire below the highest dispatched slot as superseded", async () => {
    await seedSkillFire(tx, skill, SLOT, null);
    await claim();
    await seedSkillFire(tx, skill, EARLIER, null);

    expect(await claim(EARLIER)).toEqual({ kind: "skipped", reason: "superseded" });
    expect(await lastDispatchedFor()).toEqual(SLOT);
  });

  it("refuses a discarded fire with its reason", async () => {
    const { id } = await seedSkillFire(tx, skill, SLOT, null);
    await tx((trx) => agentStore.skipFire(trx, id, { reason: "discarded", resolvedAt: EARLIER }));

    expect(await claim()).toEqual({ kind: "skipped", reason: "discarded" });
  });

  it("claims nothing for an event whose fire went with its schedule", async () => {
    const { id: fireId } = await seedSkillFire(tx, skill, SLOT, NOW);
    await tx((trx) => agentStore.skipFire(trx, fireId, { reason: "discarded", resolvedAt: NOW }));
    await db.delete(scheduleFires);

    expect(await claim(SLOT, fireId)).toEqual({ kind: "fire_gone" });
    expect(await fires()).toEqual([]);
  });

  it("leaves another fire of the slot to its own event", async () => {
    const { id } = await seedSkillFire(tx, skill, SLOT, null);

    expect(await claim(SLOT, skill.id)).toEqual({ kind: "fire_gone" });
    expect(await skip(skill.id)).toEqual({ kind: "replaced" });

    expect(await fires()).toMatchObject([{ id, status: "owed" }]);
    expect(await db.select().from(skillRuns)).toEqual([]);
    const run = await start();
    assertKind(run, "execute");
    expect(await skip(skill.id)).toEqual({ kind: "replaced" });
    expect(await skip(id)).toMatchObject({ kind: "recovered", row: { id: run.runId } });
  });

  it("writes the fire of an event owed before fires had rows", async () => {
    expect(await claim()).toEqual({ kind: "claimed" });

    expect(await fires()).toMatchObject([
      { scheduledFor: SLOT, status: "dispatched", missedSlots: 0, expiresAt: null },
    ]);
  });

  it.each([
    {
      change: "deployed",
      apply: () => tx((trx) => store.updateSkillSha(trx, { id: skill.id, gitSha: "f".repeat(40) })),
    },
    { change: "disabled", apply: () => tx((trx) => store.disableSkill(trx, skill.id)) },
    {
      change: "unscheduled",
      apply: async () => {
        await db
          .update(skills)
          .set({ scheduleId: null, runAsUserId: null, runAsProfileId: null })
          .where(eq(skills.id, skill.id));
      },
    },
  ])("claims nothing for a skill $change since the run was prepared", async ({ apply }) => {
    await seedSkillFire(tx, skill, SLOT, null);
    await apply();

    expect(await claim()).toEqual({ kind: "skill_changed" });
    expect(await fires()).toMatchObject([{ status: "owed" }]);
  });
});

describe("a keyed run's claim", () => {
  it("commits with the run, and a retry whose result was lost finds both", async () => {
    await seedSkillFire(tx, skill, SLOT, null);

    const first = await start();
    const retried = await start();

    assertKind(first, "execute");
    expect(retried).toEqual({ kind: "inflight", runId: first.runId });
    expect(await fires()).toMatchObject([{ status: "dispatched" }]);
    expect(await db.select().from(skillRuns)).toHaveLength(1);
  });

  it("leaves the fire owed when the run's transaction rolls back", async () => {
    await seedSkillFire(tx, skill, SLOT, null);
    const lost: Transactor = (cb) =>
      tx(async (trx) => {
        await cb(trx);
        throw new Error("db blip");
      });

    await expect(start(lost)).rejects.toThrow("db blip");

    expect(await fires()).toMatchObject([{ status: "owed" }]);
    expect(await lastDispatchedFor()).toBeNull();
    expect(await db.select().from(skillRuns)).toEqual([]);
  });

  it("writes no run when the claim refuses", async () => {
    await seedSkillFire(tx, skill, SLOT, NOW);

    expect(await start()).toEqual({
      kind: "refused",
      refusal: { kind: "skipped", reason: "expired" },
    });
    expect(await db.select().from(skillRuns)).toEqual([]);
  });
});

describe("skipKeyedFire", () => {
  it("resolves the owed fire with its tombstone, once", async () => {
    await seedSkillFire(tx, skill, SLOT, null);

    expect(await skip()).toEqual({ kind: "inserted" });
    expect(await skip()).toMatchObject({ kind: "recovered" });

    expect(await fires()).toMatchObject([{ status: "dispatched", resolvedAt: NOW }]);
    expect(await lastDispatchedFor()).toEqual(SLOT);
    expect(await start()).toMatchObject({ kind: "replay" });
  });

  it("skips a fire past its deadline as expired, with no tombstone", async () => {
    await seedSkillFire(tx, skill, SLOT, NOW);

    expect(await skip()).toEqual({ kind: "already_skipped", reason: "expired" });

    expect(await fires()).toMatchObject([{ status: "skipped", skipReason: "expired" }]);
    expect(await db.select().from(skillRuns)).toEqual([]);
  });

  it("leaves the key to the run that holds it", async () => {
    await seedSkillFire(tx, skill, SLOT, null);
    const run = await start();

    assertKind(run, "execute");
    expect(await skip()).toMatchObject({ kind: "recovered", row: { id: run.runId } });
  });

  it("leaves an already skipped fire's reason as the one record of the skip", async () => {
    await seedSkillFire(tx, skill, SLOT, NOW);
    await claim();

    expect(await skip()).toEqual({ kind: "already_skipped", reason: "expired" });
    expect(await db.select().from(skillRuns)).toEqual([]);
  });

  it("writes the tombstone alone for a skill with no schedule left", async () => {
    await db
      .update(skills)
      .set({ scheduleId: null, runAsUserId: null, runAsProfileId: null })
      .where(eq(skills.id, skill.id));

    expect(await skip()).toEqual({ kind: "inserted" });
    expect(await fires()).toEqual([]);
  });
});
