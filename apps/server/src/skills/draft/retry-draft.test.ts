import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import { retryDraft } from "./retry-draft.js";
import type { SkillDraftState } from "./state.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const unfinished: Extract<SkillDraftState, { status: "authoring" }> = {
  status: "authoring",
  taskId: null,
  findings: ["the suite failed"],
};
const stoppedAt = (
  retry: Extract<SkillDraftState, { status: "blocked" }>["retry"],
): SkillDraftTarget => ({
  state: { status: "blocked", taskId: TASK, retry, cardPostedAt: null },
  blockedReason: "internal",
});

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let owner: string;
const draftStore = new DrizzleSkillDraftStore();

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
});

const tapOn = (draft: SkillDraftRow) => ({
  draftId: draft.id,
  parkSeq: draft.parkSeq,
  userId: owner,
});
const read = async (id: string) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft");
const wakeIds = async () => (await db.select().from(owedEventsTable)).map((row) => row.eventId);

describe("retryDraft", () => {
  it.each<[string, Parameters<typeof stoppedAt>[0]]>([
    ["a new task", unfinished],
    ["the task it was waiting on", { ...unfinished, taskId: TASK }],
    ["the register of the task's commit", { status: "registering", taskId: TASK }],
  ])("restores %s", async (_what, kept) => {
    const draft = await seedDraft(tx, owner, { state: unfinished }, stoppedAt(kept));
    expectOk(await retryDraft(deps(), tapOn(draft)));
    expect(await read(draft.id)).toMatchObject({ state: kept, blockedReason: null });
    expect(await wakeIds()).toEqual([`skill-draft-wake-${draft.id}-tap-p1`]);
  });

  it("refuses where trying again can't help", async () => {
    const draft = await seedDraft(tx, owner, { state: unfinished }, stoppedAt(null));
    expect((await retryDraft(deps(), tapOn(draft)))._unsafeUnwrapErr()).toEqual({
      kind: "no_retry",
    });
  });
});
