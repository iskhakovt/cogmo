import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents as owedEventsTable } from "../../temporal/store/schema.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDraft, seedUser } from "../../test/skill-drafts.js";
import { DrizzleSkillDraftStore, type SkillDraftRow } from "../store/drafts.js";
import { approveDraftSpec } from "./approve-draft-spec.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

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

describe("approveDraftSpec", () => {
  it("starts the authoring and owes the wake of the park it leaves", async () => {
    const draft = await seedDraft(tx, owner);
    expectOk(await approveDraftSpec(deps(), tapOn(draft)));
    expect((await read(draft.id)).state).toEqual({
      status: "authoring",
      taskId: null,
      findings: [],
    });
    expect(await wakeIds()).toEqual([`skill-draft-wake-${draft.id}-tap-p0`]);
  });

  it("takes one tap of two", async () => {
    const draft = await seedDraft(tx, owner);
    expectOk(await approveDraftSpec(deps(), tapOn(draft)));
    expect((await approveDraftSpec(deps(), tapOn(draft)))._unsafeUnwrapErr()).toEqual({
      kind: "stale",
      status: "authoring",
    });
  });

  it("refuses a card of an earlier spec, and anyone but the owner", async () => {
    const draft = await seedDraft(tx, owner, {
      state: { status: "specifying", cardPostedAt: null },
    });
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
    const draft = await seedDraft(tx, owner);
    expect(
      (await approveDraftSpec(deps(), { ...tapOn(draft), draftId: TASK }))._unsafeUnwrapErr(),
    ).toEqual({
      kind: "not_found",
    });
  });

  it("moves the draft even when its wake is refused, and logs that", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
    const draft = await seedDraft(tx, owner);
    const owedEvents = {
      record: async () => [
        { kind: "refused" as const, eventId: "e", reason: "invalid_event" as const },
      ],
    };
    expectOk(await approveDraftSpec({ ...deps(), owedEvents }, tapOn(draft)));
    expect((await read(draft.id)).status).toBe("authoring");
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ draftId: draft.id }),
      "draft wake refused",
    );
    logged.mockRestore();
  });
});
