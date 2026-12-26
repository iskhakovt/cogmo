import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDraft, seedUser } from "../../test/skill-drafts.js";
import { DrizzleSkillDraftStore, type SkillDraftTarget } from "../store/drafts.js";
import { parkDraft } from "./park-draft.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const draftStore = new DrizzleSkillDraftStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const seed = async (...path: SkillDraftTarget[]) => seedDraft(tx, await seedUser(db), ...path);
const read = async (id: string) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft");

describe("parkDraft", () => {
  it.each([
    { status: "authoring", taskId: null, findings: ["told"] },
    { status: "authoring", taskId: TASK, findings: [] },
    { status: "registering", taskId: TASK },
  ] as const)("stops %j as it was, for Retry to restore", async (state) => {
    const stage =
      state.status === "authoring" ? { ...state, findings: [...state.findings] } : state;
    const draft = await seed({ state: stage });

    expect(await parkDraft({ runInTx: tx, draftStore }, draft)).toBe(true);

    expect(await read(draft.id)).toMatchObject({
      status: "blocked",
      blockedReason: "internal",
      parkSeq: 1,
      state: { taskId: state.taskId, retry: state, cardPostedAt: null },
    });
  });

  it("leaves a draft that got its task after it was read", async () => {
    const draft = await seed({ state: { status: "authoring", taskId: null, findings: [] } });
    await tx((trx) =>
      draftStore.transitionDraft(
        trx,
        draft,
        { state: { status: "authoring", taskId: TASK, findings: [] } },
        { attempt: 1 },
      ),
    );
    const admitted = await read(draft.id);

    expect(await parkDraft({ runInTx: tx, draftStore }, draft)).toBe(false);

    expect(await read(draft.id)).toEqual(admitted);
  });

  it("changes nothing when it runs again after its commit", async () => {
    const draft = await seed({ state: { status: "registering", taskId: TASK } });
    await parkDraft({ runInTx: tx, draftStore }, draft);
    const parked = await read(draft.id);

    expect(await parkDraft({ runInTx: tx, draftStore }, draft)).toBe(false);

    expect(await read(draft.id)).toEqual(parked);
  });

  it("leaves one its owner abandoned", async () => {
    const draft = await seed({ state: { status: "registering", taskId: TASK } });
    await tx((trx) => draftStore.transitionDraft(trx, draft, { state: { status: "abandoned" } }));
    expect(await parkDraft({ runInTx: tx, draftStore }, draft)).toBe(false);
  });
});
