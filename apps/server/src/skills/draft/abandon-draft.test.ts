import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents as owedEventsTable } from "../../temporal/store/schema.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDraft, seedUser } from "../../test/skill-drafts.js";
import {
  DrizzleSkillDraftStore,
  type SkillDraftRow,
  type SkillDraftTarget,
} from "../store/drafts.js";
import { abandonDraft } from "./abandon-draft.js";
import { approveDraftSpec } from "./approve-draft-spec.js";
import type { SkillDraftState } from "./state.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const DEPLOY = "019e0df3-be2c-78b2-a392-c19ef36d1ff5";
const unfinished: Extract<SkillDraftState, { status: "authoring" }> = {
  status: "authoring",
  taskId: null,
  findings: ["the suite failed"],
};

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

const tapOn = (draft: SkillDraftRow) => ({
  draftId: draft.id,
  parkSeq: draft.parkSeq,
  userId: owner,
});
const read = async (id: string) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft");
const wakeIds = async () => (await db.select().from(owedEventsTable)).map((row) => row.eventId);

describe("abandonDraft", () => {
  const command = { kind: "command" } as const;

  it("ends the draft, cancels its task and owes the wake", async () => {
    const draft = await seedDraft(tx, owner, { state: { ...unfinished, taskId: TASK } });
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
    const draft = await seedDraft(tx, owner);
    expectOk(await approveDraftSpec(deps(), tapOn(draft)));
    const by = { kind: "card", status: "specifying", parkSeq: draft.parkSeq } as const;
    expect(
      (await abandonDraft(deps(), { draftId: draft.id, userId: owner, by }))._unsafeUnwrapErr(),
    ).toEqual({ kind: "stale", status: "authoring" });
    expect(cancelTaskIfActive).not.toHaveBeenCalled();
  });

  it("takes the card's Abandon at its own park, with no task to cancel", async () => {
    const draft = await seedDraft(tx, owner);
    const by = { kind: "card", status: "specifying", parkSeq: 0 } as const;
    expectOk(await abandonDraft(deps(), { draftId: draft.id, userId: owner, by }));
    expect(cancelTaskIfActive).not.toHaveBeenCalled();
  });

  it("ends a stopped draft by its own card only, with the task it stopped on", async () => {
    const stop: SkillDraftTarget = {
      state: { status: "blocked", taskId: TASK, retry: unfinished, cardPostedAt: null },
      blockedReason: "task_failed",
    };
    const draft = await seedDraft(tx, owner, stop, { state: unfinished }, stop);
    const abandon = (parkSeq: number) =>
      abandonDraft(deps(), {
        draftId: draft.id,
        userId: owner,
        by: { kind: "card", status: "blocked", parkSeq },
      });
    expect((await abandon(draft.parkSeq - 1))._unsafeUnwrapErr()).toEqual({
      kind: "stale",
      status: "blocked",
    });
    expect(cancelTaskIfActive).not.toHaveBeenCalled();
    expectOk(await abandon(draft.parkSeq));
    expect(cancelTaskIfActive).toHaveBeenCalledWith(expect.anything(), TASK, "user_cancelled");
  });

  it("leaves a pending deploy to Deny, and an ended draft as it is", async () => {
    const pending = await seedDraft(
      tx,
      owner,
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
    const draft = await seedDraft(tx, owner);
    const args = { draftId: draft.id, userId: await seedUser(db), by: command };
    expect((await abandonDraft(deps(), args))._unsafeUnwrapErr()).toEqual({ kind: "not_owner" });
  });
});
