import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore } from "../../agent/coding/store/index.js";
import type { Database, Transactor } from "../../db/index.js";
import type { DraftCardAction } from "../../skills/draft/draft-keyboard.js";
import {
  DrizzleSkillDraftStore,
  type SkillDraftRow,
  type SkillDraftStatus,
  type SkillDraftTarget,
} from "../../skills/store/drafts.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { mockTransportStore } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDraft, seedUser } from "../../test/skill-drafts.js";
import { createSkillDrafts } from "./skill-drafts.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const AWAITING: SkillDraftTarget = {
  state: { status: "awaiting_approval", taskId: TASK, deployId: TASK, cardPostedAt: null },
};
const EXISTS: SkillDraftTarget = {
  state: { status: "blocked", taskId: TASK, retry: null, cardPostedAt: null },
  blockedReason: "skill_exists",
};

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
/** The user behind each platform handle. */
let users: { owner: string; other: string };
const draftStore = new DrizzleSkillDraftStore();
const wake = vi.fn(async () => {});

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  users = { owner: await seedUser(db), other: await seedUser(db) };
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

function drafts(wired: { draftStore: DrizzleSkillDraftStore | undefined }) {
  return createSkillDrafts({
    channelId: "tg",
    runInTx: tx,
    transportStore: mockTransportStore({
      resolveUser: vi.fn(async (_tx: unknown, _channel: string, handle: string) => {
        const userId = new Map(Object.entries(users)).get(handle);
        return userId === undefined ? undefined : { userId, identityId: "i-1" };
      }),
    }),
    codingStore: mock<CodingStore>(),
    owedEvents: new DrizzleOwedEventStore(),
    relay: { wake },
    ...wired,
  });
}
const wired = () => drafts({ draftStore });

const seed = (...path: SkillDraftTarget[]) => seedDraft(tx, users.owner, ...path);
const statusOf = async ({ id }: SkillDraftRow) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft").status;

describe("transport.skillDrafts.tap", () => {
  it.each([
    ["approve", [], "authoring"],
    ["abandon", [], "abandoned"],
    [
      "retry",
      [
        {
          state: {
            status: "blocked",
            taskId: null,
            retry: { status: "authoring", taskId: null, findings: [] },
            cardPostedAt: null,
          },
          blockedReason: "repo_unconfigured",
        },
      ],
      "authoring",
    ],
  ] satisfies [DraftCardAction, SkillDraftTarget[], SkillDraftStatus][])(
    "%s moves the draft and hurries its wake",
    async (action, path, status) => {
      const draft = await seed(...path);
      const tap = { draftId: draft.id, parkSeq: draft.parkSeq, action };

      expect(expectOk(await wired().tap(tap, "owner"))).toEqual({ skillName: "tide-times" });

      expect(await statusOf(draft)).toBe(status);
      expect(wake).toHaveBeenCalled();
    },
  );

  it("names each refusal, and moves nothing", async () => {
    const draft = await seed(EXISTS);
    const at = { draftId: draft.id, parkSeq: draft.parkSeq };
    const refusal = async (tap: Parameters<ReturnType<typeof drafts>["tap"]>[0], handle: string) =>
      (await wired().tap(tap, handle))._unsafeUnwrapErr();

    expect(await refusal({ ...at, action: "abandon" }, "other")).toMatchObject({
      code: "access_denied",
    });
    expect(await refusal({ ...at, action: "abandon" }, "stranger")).toEqual({
      code: "identity_rejected",
    });
    expect(await refusal({ ...at, action: "retry" }, "owner")).toEqual({
      code: "skill_draft_no_retry",
    });
    expect(await refusal({ ...at, parkSeq: 0, action: "abandon" }, "owner")).toEqual({
      code: "skill_draft_moved_on",
      status: "blocked",
    });
    expect(await refusal({ ...at, draftId: TASK, action: "abandon" }, "owner")).toEqual({
      code: "skill_draft_not_found",
      draftId: TASK,
    });
    expect(await statusOf(draft)).toBe("blocked");
  });
});

describe("transport.skillDrafts.abandon", () => {
  it("ends the caller's draft while it is being written", async () => {
    const draft = await seed({ state: { status: "authoring", taskId: TASK, findings: [] } });
    expect(expectOk(await wired().abandon("owner", "tide-times"))).toEqual({
      skillName: "tide-times",
    });
    expect(await statusOf(draft)).toBe("abandoned");
  });

  it("refuses a name with no open draft, and a draft whose deploy waits", async () => {
    expect((await wired().abandon("owner", "tide-times"))._unsafeUnwrapErr()).toEqual({
      code: "skill_draft_none_open",
      name: "tide-times",
    });
    const draft = await seed(AWAITING);
    expect((await wired().abandon("owner", "tide-times"))._unsafeUnwrapErr()).toEqual({
      code: "skill_draft_deploy_pending",
    });
    expect(await statusOf(draft)).toBe("awaiting_approval");
  });
});

describe("transport.skillDrafts.list", () => {
  it("lists the caller's open drafts and nobody else's", async () => {
    const draft = await seed(EXISTS);
    expect(expectOk(await wired().list("owner"))).toEqual([
      {
        name: "tide-times",
        status: "blocked",
        blockedReason: "skill_exists",
        queued: false,
        since: draft.transitionedAt,
      },
    ]);
    expect(expectOk(await wired().list("other"))).toEqual([]);
    await tx((trx) => draftStore.transitionDraft(trx, draft, { state: { status: "abandoned" } }));
    expect(expectOk(await wired().list("owner"))).toEqual([]);
  });

  it("is queued from its approval until its coding task is admitted", async () => {
    const authoring = (taskId: string | null): SkillDraftTarget => ({
      state: { status: "authoring", taskId, findings: [] },
    });
    const approved = await seed(authoring(null));
    expect(expectOk(await wired().list("owner"))).toMatchObject([{ queued: true }]);

    await tx((trx) => draftStore.transitionDraft(trx, approved, authoring(TASK)));
    expect(expectOk(await wired().list("owner"))).toMatchObject([{ queued: false }]);
  });

  it("is off where skills aren't wired", async () => {
    const off = drafts({ draftStore: undefined });
    expect((await off.list("owner"))._unsafeUnwrapErr()).toEqual({ code: "skills_disabled" });
  });
});
