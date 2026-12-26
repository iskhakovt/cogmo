import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDeploy, seedUser, skillSpec } from "../../test/skill-drafts.js";
import { DrizzleSkillDraftStore, type SkillDraftRow, type SkillDraftTarget } from "./drafts.js";
import { skillDrafts } from "./schema.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleSkillDraftStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

async function insert(key: string, name = "tide-times") {
  const ownerUserId = await seedUser(db);
  return tx((trx) =>
    store.insertDraft(trx, {
      ownerUserId,
      channelType: "telegram",
      platformAddress: "1",
      spec: skillSpec({ name }),
      idempotencyKey: key,
    }),
  );
}

async function move(from: SkillDraftRow, to: SkillDraftTarget): Promise<SkillDraftRow> {
  const moved = await tx((trx) => store.transitionDraft(trx, from, to));
  assertKind(moved, "transitioned");
  return moved.draft;
}

const authoring = {
  state: { status: "authoring" as const, taskId: null, findings: [] },
};

describe("insertDraft", () => {
  it("opens at specifying, park 0, with its card owed", async () => {
    const { kind, draft } = await insert("k1");
    expect(kind).toBe("inserted");
    expect(draft).toMatchObject({
      skillName: "tide-times",
      status: "specifying",
      attempt: 0,
      parkSeq: 0,
      blockedReason: null,
      state: { status: "specifying", cardPostedAt: null },
      spec: skillSpec(),
    });
  });

  it("returns the row an earlier attempt of the call inserted", async () => {
    const first = await insert("k1");
    const again = await insert("k1");
    expect(again.kind).toBe("inserted");
    expect(again.draft.id).toBe(first.draft.id);
  });

  it("says a name is taken by another call's open draft, and leaves that draft alone", async () => {
    const first = await insert("k1");
    const second = await insert("k2");
    expect(second.kind).toBe("taken");
    expect(second.draft).toEqual(first.draft);
  });

  it("frees the name once the draft ends", async () => {
    const { draft } = await insert("k1");
    await move(draft, { state: { status: "abandoned" } });
    expect((await insert("k2")).kind).toBe("inserted");
  });
});

describe("transitionDraft", () => {
  it("grows park_seq on entering a parked state and on no other", async () => {
    const { draft } = await insert("k1");
    const working = await move(draft, authoring);
    expect(working.parkSeq).toBe(0);
    const parked = await move(working, {
      state: { status: "blocked", taskId: null, retry: authoring.state, cardPostedAt: null },
      blockedReason: "internal",
    });
    expect(parked).toMatchObject({ parkSeq: 1, blockedReason: "internal" });
    const resumed = await move(parked, authoring);
    expect(resumed).toMatchObject({ parkSeq: 1, blockedReason: null });
  });

  it.each([
    ["status", { status: "blocked" }],
    ["park_seq", { parkSeq: 1 }],
    ["attempt", { attempt: 1 }],
  ] as const)("is stale, and writes nothing, on another %s", async (_, wrong) => {
    const { draft } = await insert("k1");
    const moved = await tx((trx) => store.transitionDraft(trx, { ...draft, ...wrong }, authoring));
    expect(moved).toEqual({ kind: "stale", status: "specifying" });
    expect(await tx((trx) => store.getDraft(trx, draft.id))).toEqual(draft);
  });

  it("tells a row that isn't there", async () => {
    const { draft } = await insert("k1");
    const moved = await tx((trx) => store.transitionDraft(trx, { ...draft, id: TASK }, authoring));
    expect(moved).toEqual({ kind: "not_found" });
  });
});

describe("the table", () => {
  it.each([
    ["a state of another status", sql`UPDATE skill_drafts SET status = 'abandoned'`],
    ["a state without its status", sql`UPDATE skill_drafts SET state = '{}'`],
    [
      "a stop without its reason",
      sql`UPDATE skill_drafts SET status = 'blocked', state = '{"status":"blocked"}'`,
    ],
    ["a reason on a draft that goes on", sql`UPDATE skill_drafts SET blocked_reason = 'denied'`],
  ])("refuses %s", async (_, statement) => {
    await insert("k1");
    await expect(db.execute(statement)).rejects.toThrow();
  });

  it("refuses a state its schema doesn't hold", async () => {
    const { draft } = await insert("k1");
    await db.execute(sql`UPDATE skill_drafts SET state = '{"status":"specifying","taskId":1}'`);
    await expect(tx((trx) => store.getDraft(trx, draft.id))).rejects.toThrow();
    await db.delete(skillDrafts).where(eq(skillDrafts.id, draft.id));
  });
});

describe("findNameHolder", () => {
  it.each([
    ["live", "went_live"],
    ["rolled_back", "went_live"],
    ["pending_approval", "pending"],
    ["denied", undefined],
  ] as const)("reads a %s deploy as %s", async (status, holder) => {
    await seedDeploy(db, "tide-times", status);
    expect(await tx((trx) => store.findNameHolder(trx, "tide-times"))).toBe(holder);
    expect(await tx((trx) => store.findNameHolder(trx, "other"))).toBeUndefined();
  });
});

it("finds the open draft by name, and none once it ended", async () => {
  const { draft } = await insert("k1");
  const byName = () => tx((trx) => store.getOpenDraftByName(trx, "tide-times"));
  expect(expectDefined(await byName(), "draft").id).toBe(draft.id);
  await move(draft, { state: { status: "abandoned" } });
  expect(await byName()).toBeUndefined();
});

describe("listOpenDraftIds", () => {
  it("lists every draft that hasn't ended, whoever owns it, up to a bound", async () => {
    const { draft: open } = await insert("k1", "a");
    const { draft: ended } = await insert("k2", "b");
    await move(ended, { state: { status: "abandoned" } });
    const { draft: other } = await insert("k3", "c");

    expect(await tx((trx) => store.listOpenDraftIds(trx))).toEqual([open.id, other.id]);
    expect(
      await tx((trx) => store.listOpenDraftIds(trx, { createdBefore: other.createdAt })),
    ).toEqual([open.id]);
  });
});
