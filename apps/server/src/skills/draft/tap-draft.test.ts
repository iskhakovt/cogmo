import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents as owedEventsTable } from "../../temporal/store/schema.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedUser, skillSpec } from "../../test/skill-drafts.js";
import {
  DrizzleSkillDraftStore,
  type SkillDraftRow,
  type SkillDraftTarget,
} from "../store/drafts.js";
import { abandonDraft } from "./abandon-draft.js";
import { approveDraftSpec } from "./approve-draft-spec.js";
import { retryDraft } from "./retry-draft.js";
import type { SkillDraftState } from "./state.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const DEPLOY = "019e0df3-be2c-78b2-a392-c19ef36d1ff5";
const unfinished: Extract<SkillDraftState, { status: "authoring" }> = {
  status: "authoring",
  taskId: null,
  findings: ["the suite failed"],
};
const stopped = {
  state: { status: "blocked" as const, taskId: TASK, retry: unfinished, cardPostedAt: null },
  blockedReason: "checks_refused" as const,
} satisfies SkillDraftTarget;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let owner: string;
const draftStore = new DrizzleSkillDraftStore();
const cancelTaskIfActive = vi.fn(async () => ({
  kind: "cancelled" as const,
  conversationId: null,
}));

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  owner = await seedUser(db);
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const deps = () => ({
  runInTx: tx,
  draftStore,
  owedEvents: new DrizzleOwedEventStore(),
  relay: { wake: () => Promise.resolve() },
  codingStore: { cancelTaskIfActive },
});

/** A draft at the end of `path`. */
async function draftAt(...path: SkillDraftTarget[]): Promise<SkillDraftRow> {
  return tx(async (trx) => {
    let { draft } = await draftStore.insertDraft(trx, {
      ownerUserId: owner,
      channelType: "telegram",
      platformAddress: "1",
      spec: skillSpec(),
      idempotencyKey: "k1",
    });
    for (const to of path) {
      const moved = await draftStore.transitionDraft(trx, draft, to);
      assertKind(moved, "transitioned");
      draft = moved.draft;
    }
    return draft;
  });
}

const tapOn = (draft: SkillDraftRow) => ({
  draftId: draft.id,
  parkSeq: draft.parkSeq,
  userId: owner,
});
const read = async (id: string) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft");
const wakeIds = async () => (await db.select().from(owedEventsTable)).map((row) => row.eventId);

describe("approveDraftSpec", () => {
  it("starts the authoring and owes the wake of the park it leaves", async () => {
    const draft = await draftAt();
    expectOk(await approveDraftSpec(deps(), tapOn(draft)));
    expect((await read(draft.id)).state).toEqual({
      status: "authoring",
      taskId: null,
      findings: [],
    });
    expect(await wakeIds()).toEqual([`skill-draft-wake-${draft.id}-tap-p0`]);
  });

  it("takes one tap of two", async () => {
    const draft = await draftAt();
    expectOk(await approveDraftSpec(deps(), tapOn(draft)));
    expect((await approveDraftSpec(deps(), tapOn(draft)))._unsafeUnwrapErr()).toEqual({
      kind: "stale",
      status: "authoring",
    });
  });

  it("refuses a card of an earlier spec, and anyone but the owner", async () => {
    const draft = await draftAt({ state: { status: "specifying", cardPostedAt: null } });
    expect(
      (await approveDraftSpec(deps(), { ...tapOn(draft), parkSeq: 0 }))._unsafeUnwrapErr().kind,
    ).toBe("stale");
    const other = await seedUser(db);
    expect(
      (await approveDraftSpec(deps(), { ...tapOn(draft), userId: other }))._unsafeUnwrapErr(),
    ).toEqual({
      kind: "not_owner",
    });
    expect((await read(draft.id)).status).toBe("specifying");
    expect(await wakeIds()).toEqual([]);
  });

  it("tells a draft that isn't there", async () => {
    const draft = await draftAt();
    expect(
      (await approveDraftSpec(deps(), { ...tapOn(draft), draftId: TASK }))._unsafeUnwrapErr(),
    ).toEqual({
      kind: "not_found",
    });
  });
});

describe("retryDraft", () => {
  it("restores what the stop kept", async () => {
    const draft = await draftAt({ state: unfinished }, stopped);
    expectOk(await retryDraft(deps(), tapOn(draft)));
    expect(await read(draft.id)).toMatchObject({ state: unfinished, blockedReason: null });
    expect(await wakeIds()).toEqual([`skill-draft-wake-${draft.id}-tap-p1`]);
  });

  it("refuses where trying again can't help", async () => {
    const draft = await draftAt(
      { state: unfinished },
      { state: { ...stopped.state, retry: null }, blockedReason: "skill_exists" },
    );
    expect((await retryDraft(deps(), tapOn(draft)))._unsafeUnwrapErr()).toEqual({
      kind: "no_retry",
    });
  });
});

describe("abandonDraft", () => {
  const command = { kind: "command" } as const;

  it("ends the draft, cancels its task and owes the wake", async () => {
    const draft = await draftAt({ state: { ...unfinished, taskId: TASK } });
    expectOk(await abandonDraft(deps(), { draftId: draft.id, userId: owner, by: command }));
    expect((await read(draft.id)).status).toBe("abandoned");
    expect(cancelTaskIfActive).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      TASK,
      "user_cancelled",
    );
    expect(await wakeIds()).toEqual([`skill-draft-wake-${draft.id}-abandon`]);
  });

  it("doesn't let the spec card's Abandon undo its Approve", async () => {
    const draft = await draftAt();
    expectOk(await approveDraftSpec(deps(), tapOn(draft)));
    const by = { kind: "card", status: "specifying", parkSeq: draft.parkSeq } as const;
    expect(
      (await abandonDraft(deps(), { draftId: draft.id, userId: owner, by }))._unsafeUnwrapErr(),
    ).toEqual({ kind: "stale", status: "authoring" });
    expect(cancelTaskIfActive).not.toHaveBeenCalled();
  });

  it("takes the card's Abandon at its own park, with no task to cancel", async () => {
    const draft = await draftAt();
    const by = { kind: "card", status: "specifying", parkSeq: 0 } as const;
    expectOk(await abandonDraft(deps(), { draftId: draft.id, userId: owner, by }));
    expect(cancelTaskIfActive).not.toHaveBeenCalled();
  });

  it("leaves a pending deploy to Deny, and an ended draft as it is", async () => {
    const pending = await draftAt(
      { state: unfinished },
      {
        state: { status: "awaiting_approval", taskId: TASK, deployId: DEPLOY, cardPostedAt: null },
      },
    );
    const args = { draftId: pending.id, userId: owner, by: command };
    expect((await abandonDraft(deps(), args))._unsafeUnwrapErr()).toEqual({
      kind: "awaiting_approval",
    });
    await tx((trx) =>
      draftStore.transitionDraft(trx, pending, {
        state: { status: "live", taskId: TASK, deployId: DEPLOY },
      }),
    );
    expect((await abandonDraft(deps(), args))._unsafeUnwrapErr()).toEqual({
      kind: "stale",
      status: "live",
    });
  });

  it("refuses anyone but the owner", async () => {
    const draft = await draftAt();
    const args = { draftId: draft.id, userId: await seedUser(db), by: command };
    expect((await abandonDraft(deps(), args))._unsafeUnwrapErr()).toEqual({ kind: "not_owner" });
  });
});
