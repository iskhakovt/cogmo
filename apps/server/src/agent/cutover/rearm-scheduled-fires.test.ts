import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { handoverWork } from "../../test/handover-work.js";
import { HANDOVER_ID, handoverAfter, rebuildAt } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { SKILL_SHA, seedScheduledSkill, seedSkillFire } from "../../test/skill-fires.js";
import { rearmScheduledFires } from "./rearm-scheduled-fires.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let work: ReturnType<typeof handoverWork>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  work = handoverWork(db, tx);
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const deps = () => ({
  runInTx: tx,
  agentStore: work.agentStore,
  owedEvents: work.h.deps.owedEvents,
  owedBatch: 100,
});
const AFTER = handoverAfter(HANDOVER_ID);
const SLOT = new Date("2026-12-08T09:00:00Z");

describe("rearmScheduledFires", () => {
  it("owes each owed fire its slot's event, and a dispatched one nothing", async () => {
    const conv = await seedConversation(tx);
    const owed = await work.owedFire(conv, SLOT);
    const dispatched = await work.owedFire(conv, SLOT);
    await tx(async (trx) => {
      const task = expectDefined(await work.agentStore.getScheduledTask(trx, dispatched), "task");
      const fire = await work.agentStore.findFire(trx, task.scheduleId, SLOT);
      await work.agentStore.claimFire(trx, expectDefined(fire, "fire").id, new Date());
    });

    expect(await rearmScheduledFires(deps(), AFTER)).toEqual(ok(1));
    expect(await rearmScheduledFires(deps(), AFTER)).toEqual(ok(1));

    expect(await work.h.owed()).toEqual([
      {
        name: "agent/scheduled-task.fire",
        id: `${owed}:2026-12-08T09:00:00.000Z`,
        data: { taskId: owed, scheduledFor: "2026-12-08T09:00:00.000Z" },
      },
    ]);
  });

  it("owes a skill's owed fire its own event", async () => {
    const { userId, profileId } = await seedConversation(tx);
    const skill = await seedScheduledSkill(tx, { userId, profileId });
    const { id: fireId } = await seedSkillFire(tx, skill, SLOT, null);

    expect(await rearmScheduledFires(deps(), AFTER)).toEqual(ok(1));

    const scheduledFor = "2026-12-08T09:00:00.000Z";
    expect(await work.h.owed()).toEqual([
      {
        name: "skills/cron.fire",
        id: `${skill.id}:${scheduledFor}`,
        data: { skillId: skill.id, gitSha: SKILL_SHA, scheduledFor, fireId },
      },
    ]);
  });

  it("leaves a fire written since the handover", async () => {
    await work.owedFire(await seedConversation(tx), SLOT);
    expect(await rearmScheduledFires(deps(), rebuildAt(new Date(0)))).toEqual(ok(0));
  });

  it("counts out a refused fire", async () => {
    const taskId = await work.owedFire(await seedConversation(tx), SLOT);
    await work.unparseableRefusal(`${taskId}:${SLOT.toISOString()}`);
    expect(await rearmScheduledFires(deps(), AFTER)).toEqual(ok(0));
  });
});
