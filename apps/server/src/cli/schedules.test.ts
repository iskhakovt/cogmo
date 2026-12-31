import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { seedConversation } from "../test/agent-store-fixtures.js";
import { assertKind, expectOk } from "../test/assertions.js";
import { captureIo, mockTransportStore } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { SKILL_SHA, seedScheduledSkill, seedSkillFire } from "../test/skill-fires.js";
import { someoneThere } from "../test/someone-there.js";
import { type CliIo, runCli } from "./run.js";
import { type SchedulesCliDeps, schedulesCli } from "./schedules.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const NOW = new Date("2026-05-14T09:30:00.000Z");
const SLOT = new Date("2026-05-14T09:00:00.000Z");
const MISSING = "019d0000-0000-7000-8000-0000000000ff";

function deps(over: Partial<SchedulesCliDeps> = {}): SchedulesCliDeps {
  return {
    runInTx: tx,
    agentStore: store,
    transportStore: mockTransportStore({
      findReachableChannelsForUserProfile: vi.fn().mockResolvedValue([
        {
          channelId: "ch-1",
          channelType: "telegram",
          platformAddress: "42",
          receive: "routed",
          current: null,
        },
      ]),
      persistInbound: vi.fn().mockResolvedValue({ id: "019d0000-0000-7000-8000-000000000001" }),
      findInboundByIdempotencyKey: vi.fn().mockResolvedValue({
        id: "019d0000-0000-7000-8000-000000000001",
        conversationId: "019d0000-0000-7000-8000-000000000002",
      }),
    }),
    owedEvents: new DrizzleOwedEventStore(),
    isSomeoneThere: someoneThere(() => false),
    idleTimeoutMs: 5 * 60_000,
    clock: () => NOW,
    ...over,
  };
}

function run(argv: readonly string[], d: SchedulesCliDeps, io: CliIo): Promise<number> {
  return runCli(
    schedulesCli(io, async () => d),
    argv,
    io,
  );
}

/** A task and the fire of its slot, moved to `state`. */
async function seedFire(
  state: "owed" | "dispatched" | "skipped",
  scheduledFor = SLOT,
): Promise<{ fireId: string; taskId: string }> {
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
      prompt: "p",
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
      scheduledFor,
      missedSlots: 0,
      expiresAt: null,
      initial: { status: "owed" },
    }),
  );
  if (state === "dispatched") await tx((trx) => store.claimFire(trx, fire.id, NOW));
  if (state === "skipped") {
    await tx((trx) => store.skipFire(trx, fire.id, { reason: "superseded", resolvedAt: NOW }));
  }
  return { fireId: fire.id, taskId: task.id };
}

async function status(fireId: string) {
  return (await tx((trx) => store.getFire(trx, fireId)))?.status;
}

/** The event a skill's fire of `SLOT` is delivered by. */
const skillFire = (skillId: string, fireId: string) => ({
  name: "skills/cron.fire",
  data: { skillId, gitSha: SKILL_SHA, scheduledFor: SLOT.toISOString(), fireId },
});

describe("schedulesCli", () => {
  it("lists owed fires with their age, and recently skipped ones with their reasons", async () => {
    const owed = await seedFire("owed");
    const skipped = await seedFire("skipped");
    const { io, out } = captureIo();

    expect(await run(["fires", "list"], deps(), io)).toBe(0);

    expect(out[0]).toBe("Owed: 1.");
    expect(out[2]).toMatch(
      new RegExp(`^${owed.fireId}\ttask ${owed.taskId}\t${SLOT.toISOString()}\t`),
    );
    expect(out[3]).toBe("Skipped in the last 24 hours: 1.");
    expect(out[5]).toBe(
      `${skipped.fireId}\ttask ${skipped.taskId}\t${SLOT.toISOString()}\tsuperseded\t0s ago`,
    );
  });

  it("lists a skill's fire, and retry owes its event again under a new id", async () => {
    const { userId, profileId } = await seedConversation(tx);
    const skill = await seedScheduledSkill(tx, { userId, profileId });
    const { id } = await seedSkillFire(tx, skill, SLOT, null);
    const { io, out } = captureIo();

    expect(await run(["fires", "list"], deps(), io)).toBe(0);
    expect(out[2]).toMatch(new RegExp(`^${id}\\tskill ${skill.id}\\t`));

    expect(await run(["fires", "retry", id], deps(), io)).toBe(0);
    expect(await run(["fires", "retry", id], deps(), io)).toBe(0);

    const owed = await tx((trx) =>
      new DrizzleOwedEventStore().listDue(trx, { afterId: null, limit: 10 }),
    );
    const events = owed.map((due) => {
      assertKind(due, "parsed");
      return due.row;
    });
    expect(events.map(({ event }) => event)).toEqual([
      expect.objectContaining(skillFire(skill.id, id)),
      expect.objectContaining(skillFire(skill.id, id)),
    ]);
    expect(new Set(events.map(({ eventId }) => eventId)).size).toBe(2);
    expect(await status(id)).toBe("owed");
  });

  it("retry of a skill's resolved fire owes nothing", async () => {
    const { userId, profileId } = await seedConversation(tx);
    const skill = await seedScheduledSkill(tx, { userId, profileId });
    const { id } = await seedSkillFire(tx, skill, SLOT, null);
    await tx((trx) => store.skipFire(trx, id, { reason: "expired", resolvedAt: NOW }));
    const { io, err } = captureIo();

    expect(await run(["fires", "retry", id], deps(), io)).toBe(1);

    expect(err).toEqual([`Fire ${id} is skipped (expired), not run.`]);
    expect(
      await tx((trx) => new DrizzleOwedEventStore().listDue(trx, { afterId: null, limit: 10 })),
    ).toEqual([]);
  });

  it("lists none of either", async () => {
    const { io, out } = captureIo();
    expect(await run(["fires", "list"], deps(), io)).toBe(0);
    expect(out).toEqual(["Owed: none.", "Skipped in the last 24 hours: none."]);
  });

  it("retry admits an owed fire and exits 0", async () => {
    const { fireId } = await seedFire("owed");
    const { io, out } = captureIo();
    expect(await run(["fires", "retry", fireId], deps(), io)).toBe(0);
    expect(out[0]).toContain(`Fire ${fireId} dispatched`);
    expect(await status(fireId)).toBe("dispatched");
  });

  it("retry of a dispatched fire reports its dispatch and writes nothing", async () => {
    const { fireId } = await seedFire("dispatched");
    const d = deps();
    const { io, out } = captureIo();
    expect(await run(["fires", "retry", fireId], d, io)).toBe(0);
    expect(out[0]).toContain("dispatched onto conversation 019d0000-0000-7000-8000-000000000002");
    expect(d.transportStore.persistInbound).not.toHaveBeenCalled();
  });

  it("retry of a skipped fire reports its reason and exits 1", async () => {
    const { fireId } = await seedFire("skipped");
    const { io, err } = captureIo();
    expect(await run(["fires", "retry", fireId], deps(), io)).toBe(1);
    expect(err).toEqual([`Fire ${fireId} is skipped (superseded), not run.`]);
  });

  it("retry and discard of a missing fire exit 1", async () => {
    for (const command of ["retry", "discard"]) {
      const { io, err } = captureIo();
      expect(await run(["fires", command, MISSING], deps(), io)).toBe(1);
      expect(err).toEqual([`No fire ${MISSING}.`]);
    }
  });

  it("discard skips an owed fire and exits 0", async () => {
    const { fireId } = await seedFire("owed");
    const { io, out } = captureIo();
    expect(await run(["fires", "discard", fireId], deps(), io)).toBe(0);
    expect(out).toEqual([`Discarded fire ${fireId}, unrun.`]);
    expect(await tx((trx) => store.getFire(trx, fireId))).toMatchObject({
      status: "skipped",
      skipReason: "discarded",
    });
  });

  it("discard of a dispatched or skipped fire changes nothing and exits 1", async () => {
    const dispatched = await seedFire("dispatched");
    const skipped = await seedFire("skipped");
    const first = captureIo();
    expect(await run(["fires", "discard", dispatched.fireId], deps(), first.io)).toBe(1);
    expect(first.err).toEqual([
      `Fire ${dispatched.fireId} was already dispatched; nothing was cancelled.`,
    ]);
    const second = captureIo();
    expect(await run(["fires", "discard", skipped.fireId], deps(), second.io)).toBe(1);
    expect(second.err).toEqual([`Fire ${skipped.fireId} was already skipped (superseded).`]);
    expect(await status(dispatched.fireId)).toBe("dispatched");
  });

  it("reports a serialization failure that outlasted the retries as contended, exit 1", async () => {
    const { fireId } = await seedFire("owed");
    const serialization = Object.assign(new Error("could not serialize access"), {
      cause: { code: "40001" },
    });
    const d = deps({ runInTx: () => Promise.reject(serialization) });
    for (const command of ["retry", "discard"]) {
      const { io, err } = captureIo();
      expect(await run(["fires", command, fireId], d, io)).toBe(1);
      expect(err).toEqual([
        `Fire ${fireId}: contended, nothing was written; run the command again.`,
      ]);
    }
  });

  it("rejects an id that is no UUID before loading anything", async () => {
    const load = vi.fn(async () => deps());
    const { io } = captureIo();
    expect(await runCli(schedulesCli(io, load), ["fires", "retry", "nope"], io)).toBe(2);
    expect(load).not.toHaveBeenCalled();
  });
});
