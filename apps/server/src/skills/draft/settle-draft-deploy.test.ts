import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDeploy, seedDraft, seedUser } from "../../test/skill-drafts.js";
import { DrizzleSkillDraftStore } from "../store/drafts.js";
import { DrizzleSkillStore } from "../store/index.js";
import { settleDraftDeploy } from "./settle-draft-deploy.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const draftStore = new DrizzleSkillDraftStore();
const skillStore = new DrizzleSkillStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const settle = (id: string) => settleDraftDeploy({ runInTx: tx, draftStore, skillStore }, id);
const read = async (id: string) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft");

/** A draft waiting on a deploy that has come to `status`. */
async function awaiting(status: Parameters<typeof seedDeploy>[2]) {
  const deployId = await seedDeploy(db, "tide-times", status);
  const draft = await seedDraft(tx, await seedUser(db), {
    state: { status: "awaiting_approval", taskId: TASK, deployId, cardPostedAt: null },
  });
  return { draft, deployId };
}

describe("settleDraftDeploy", () => {
  it("waits while the deploy is pending", async () => {
    const { draft } = await awaiting("pending_approval");
    expect(await settle(draft.id)).toBe("pending");
    expect(await read(draft.id)).toEqual(draft);
  });

  it.each(["live", "rolled_back"] as const)("ends with a deploy that is %s", async (status) => {
    const { draft, deployId } = await awaiting(status);
    expect(await settle(draft.id)).toBe("moved");
    expect((await read(draft.id)).state).toEqual({ status: "live", taskId: TASK, deployId });
    expect(await settle(draft.id)).toBe("stale");
  });

  it("stops at a denied one, whose Retry is another task", async () => {
    const { draft } = await awaiting("denied");
    expect(await settle(draft.id)).toBe("moved");
    expect(await read(draft.id)).toMatchObject({
      status: "blocked",
      blockedReason: "denied",
      parkSeq: draft.parkSeq + 1,
      state: {
        taskId: TASK,
        retry: { status: "authoring", taskId: null, findings: [] },
        cardPostedAt: null,
      },
    });
  });
});
