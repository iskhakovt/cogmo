/// <reference path="../../test/vitest.d.ts" />

/**
 * The claim's races on two real connections (design/scheduling.md → Skills on
 * this scheduler). Each loser's snapshot predates the winner's commit, so it
 * fails with `40001` and decides again.
 */

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { discardScheduledFire } from "../agent/scheduling/discard-scheduled-fire.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Transactor } from "../db/index.js";
import { expectOk } from "../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../test/integration-file.js";
import { openRacingConnections, type RacingConnections } from "../test/racing-connections.js";
import { SKILL_SHA, seedScheduledSkill, seedSkillFire } from "../test/skill-fires.js";
import { claimSkillFire, skipKeyedFire } from "./claim-fire.js";
import { startRun } from "./invoke/start-run.js";
import { DrizzleSkillStore, type SkillRow, type SkillRunIdentity } from "./store/index.js";
import { skillRuns } from "./store/schema.js";

const NOW = new Date("2026-06-01T09:00:30Z");

const store = new DrizzleSkillStore();
const agentStore = new DrizzleAgentStore();
const clock = () => NOW;

let observer: Transactor;
let race: RacingConnections["race"];
let close: RacingConnections["close"];
let runAs: SkillRunIdentity;
let skill: SkillRow;
let slot: Date;
let days = 0;

beforeAll(async () => {
  ({ observer, race, close } = await openRacingConnections(fileDatabaseUrl()));
  const userId = fileDefaultUserId();
  const { id: profileId } = await observer((tx) =>
    agentStore.createProfile(tx, {
      userId,
      name: "claim-race",
      basePrompt: "be helpful",
      model: "claude-test",
      toolSet: [],
    }),
  ).then(expectOk);
  runAs = { userId, profileId };
  skill = await seedScheduledSkill(observer, runAs);
});
afterAll(() => close());

// Each test takes the day after the last one's, so no fire is superseded.
beforeEach(() => {
  slot = new Date(Date.UTC(2026, 5, ++days, 9));
});

const start = (runInTx: Transactor) =>
  startRun(
    { store, runInTx },
    {
      skillId: skill.id,
      trigger: "cron",
      inputs: {},
      gitSha: SKILL_SHA,
      runAs,
      idempotencyKey: slot.toISOString(),
      claim: (tx, prepared) =>
        claimSkillFire(
          tx,
          { store, agentStore, clock },
          { skillId: skill.id, scheduledFor: slot },
          prepared,
        ),
    },
  );

const skip = (runInTx: Transactor) =>
  runInTx((tx) =>
    skipKeyedFire(
      tx,
      { store, agentStore, clock },
      { skillId: skill.id, scheduledFor: slot },
      {
        skillId: skill.id,
        trigger: "cron",
        inputs: {},
        idempotencyKey: slot.toISOString(),
        skipReason: "handler_failed",
        message: "handler_failed",
        finishedAt: NOW,
      },
    ),
  );

const runs = () =>
  observer((tx) =>
    tx
      .select({ id: skillRuns.id })
      .from(skillRuns)
      .where(eq(skillRuns.idempotencyKey, slot.toISOString())),
  );

describe("a skill fire's claim against concurrent writers (real Postgres)", () => {
  it("two starts of one fire: the loser's retry finds the winner's run", async () => {
    const fire = await seedSkillFire(observer, skill, slot, null);

    const { won, lost, attempts } = await race(start, start);

    expect(won.kind).toBe("execute");
    expect(lost).toMatchObject({ kind: "fulfilled", value: { kind: "inflight" } });
    expect(attempts).toBe(2);
    expect(await runs()).toHaveLength(1);
    expect(await observer((tx) => agentStore.getFire(tx, fire.id))).toMatchObject({
      status: "dispatched",
    });
  });

  it("a discard that commits first: the start is refused and no run is written", async () => {
    const fire = await seedSkillFire(observer, skill, slot, null);

    const { won, lost, attempts } = await race(
      (runInTx) => discardScheduledFire({ runInTx, agentStore, clock }, { fireId: fire.id }),
      start,
    );

    expect(won).toEqual({ kind: "discarded" });
    expect(lost).toMatchObject({
      kind: "fulfilled",
      value: { kind: "refused", refusal: { kind: "skipped", reason: "discarded" } },
    });
    expect(attempts).toBe(2);
    expect(await runs()).toEqual([]);
  });

  it("a start that commits first: the discard reads the dispatch", async () => {
    const fire = await seedSkillFire(observer, skill, slot, null);

    const { won, lost, attempts } = await race(start, (runInTx) =>
      discardScheduledFire({ runInTx, agentStore, clock }, { fireId: fire.id }),
    );

    expect(won.kind).toBe("execute");
    expect(lost).toEqual({ kind: "fulfilled", value: { kind: "dispatched" } });
    expect(attempts).toBe(2);
    expect(await runs()).toHaveLength(1);
  });

  it("a start that commits first: the closing skip finds its run", async () => {
    await seedSkillFire(observer, skill, slot, null);

    const { won, lost, attempts } = await race(start, skip);

    expect(won.kind).toBe("execute");
    expect(lost).toMatchObject({ kind: "fulfilled", value: { kind: "recovered" } });
    expect(attempts).toBe(2);
    expect(await runs()).toHaveLength(1);
  });

  it("a closing skip that commits first: the start replays its tombstone", async () => {
    await seedSkillFire(observer, skill, slot, null);

    const { won, lost, attempts } = await race(skip, start);

    expect(won).toEqual({ kind: "inserted" });
    expect(lost).toMatchObject({ kind: "fulfilled", value: { kind: "replay" } });
    expect(attempts).toBe(2);
    expect(await runs()).toHaveLength(1);
  });

  it("a disable that commits first: the start is refused and the fire stays owed", async () => {
    const fire = await seedSkillFire(observer, skill, slot, null);

    const { lost, attempts } = await race(
      (runInTx) => runInTx((tx) => store.disableSkill(tx, skill.id)),
      start,
    );
    await observer((tx) => store.enableSkill(tx, { id: skill.id, runAs }));

    expect(lost).toMatchObject({
      kind: "fulfilled",
      value: { kind: "refused", refusal: { kind: "skill_changed" } },
    });
    expect(attempts).toBe(2);
    expect(await runs()).toEqual([]);
    expect(await observer((tx) => agentStore.getFire(tx, fire.id))).toMatchObject({
      status: "owed",
    });
  });

  it("a tick passes over a skill being disabled, which keeps its slot", async () => {
    const pick = (runInTx: Transactor) =>
      runInTx((tx) =>
        store.lockDueScheduledSkills(tx, {
          now: new Date("2027-01-01T00:00:00Z"),
          limit: 10,
          except: [],
        }),
      );
    expect(await pick(observer)).toHaveLength(1);

    const { lost } = await race(
      (runInTx) => runInTx((tx) => store.disableSkill(tx, skill.id)),
      pick,
    );
    await observer((tx) => store.enableSkill(tx, { id: skill.id, runAs }));

    expect(lost).toEqual({ kind: "fulfilled", value: [] });
    expect(await pick(observer)).toHaveLength(1);
  });
});
