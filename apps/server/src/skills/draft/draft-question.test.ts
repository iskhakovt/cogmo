import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore } from "../../agent/coding/store/index.js";
import type { AnswerSource } from "../../agent/question.js";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDraft, seedUser, skillSpec } from "../../test/skill-drafts.js";
import {
  DrizzleSkillDraftStore,
  type SkillDraftRow,
  type SkillDraftStatus,
  type SkillDraftTarget,
} from "../store/drafts.js";
import { draftQuestion } from "./draft-question.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const EXISTS: SkillDraftTarget = {
  state: { status: "blocked", taskId: TASK, retry: null, cardPostedAt: null },
  blockedReason: "skill_exists",
};
const UNCONFIGURED: SkillDraftTarget = {
  state: {
    status: "blocked",
    taskId: null,
    retry: { status: "authoring", taskId: null, findings: [] },
    cardPostedAt: null,
  },
  blockedReason: "repo_unconfigured",
};

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let owner: string;
let other: string;
const draftStore = new DrizzleSkillDraftStore();
const FROM: AnswerSource = { identityId: "identity-1", conversationId: null };
const wake = vi.fn(async () => {});

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  owner = await seedUser(db);
  other = await seedUser(db);
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

function answer(code: string, userId: string) {
  const questions = draftQuestion({
    runInTx: tx,
    draftStore,
    codingStore: mock<CodingStore>(),
    owedEvents: new DrizzleOwedEventStore(),
    relay: { wake },
  });
  return expectDefined(questions.get("draft"), "answerer")(code, userId, FROM);
}

const seed = (...path: SkillDraftTarget[]) => seedDraft(tx, owner, ...path);
const statusOf = async ({ id }: SkillDraftRow) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft").status;
/** Callback data as 4.1.0 posted it, written out: cards already in a chat carry these bytes. */
const codeOf = ({ id, parkSeq }: SkillDraftRow, action: string) =>
  `draft:${id}:${action}:${parkSeq}`;
const replaced = (text: string, toast: string) => ({ toast, question: { kind: "replace", text } });

describe("a draft card's buttons", () => {
  it.each([
    [
      "approve",
      [],
      "authoring",
      "Approved",
      "✍️ Skill tide-times is being written. The next message comes when it is ready or stuck; /skills shows where it is.",
    ],
    ["abandon", [], "abandoned", "Abandoned", "🗑️ Draft of tide-times abandoned."],
    [
      "retry",
      [UNCONFIGURED],
      "authoring",
      "Trying again",
      "🔁 Skill tide-times: trying again. /skills shows where it is.",
    ],
  ] satisfies [string, SkillDraftTarget[], SkillDraftStatus, string, string][])(
    "%s moves the draft, hurries its wake and takes the card's place",
    async (action, path, status, toast, text) => {
      const draft = await seed(...path);

      expect(await answer(codeOf(draft, action), owner)).toEqual(replaced(text, toast));

      expect(await statusOf(draft)).toBe(status);
      expect(wake).toHaveBeenCalled();
    },
  );

  it.each<[string, SkillDraftTarget[]]>([
    ["approve", []],
    ["retry", [UNCONFIGURED]],
  ])("moves a draft once, however often %s is tapped", async (action, path) => {
    const draft = await seed(...path);
    await answer(codeOf(draft, action), owner);
    wake.mockClear();

    const text = "This card is out of date: the draft is being written.";
    expect(await answer(codeOf(draft, action), owner)).toEqual(replaced(text, text));
    expect(await answer(codeOf(draft, "abandon"), owner)).toEqual(replaced(text, text));

    expect(await statusOf(draft)).toBe("authoring");
    expect(wake).not.toHaveBeenCalled();
  });

  it.each<[string, SkillDraftTarget[], SkillDraftStatus]>([
    ["approve", [], "specifying"],
    ["abandon", [], "specifying"],
    ["retry", [UNCONFIGURED], "blocked"],
  ])("refuses another user's %s, and leaves the owner their card", async (action, path, status) => {
    const draft = await seed(...path);
    expect(await answer(codeOf(draft, action), other)).toEqual({
      toast: "Access denied — only whoever asked for this skill can decide on it.",
      question: { kind: "keep" },
    });
    expect(await statusOf(draft)).toBe(status);
  });

  it("refuses the Retry of an earlier card of a draft that is stopped again", async () => {
    const draft = await seed(UNCONFIGURED);
    const text = "This card is out of date: the draft is stopped.";
    expect(await answer(`draft:${draft.id}:retry:${draft.parkSeq - 1}`, owner)).toEqual(
      replaced(text, text),
    );
    expect(await statusOf(draft)).toBe("blocked");
    expect(wake).not.toHaveBeenCalled();
  });

  describe("whose spec passes what one message held", () => {
    const CUT = {
      toast:
        "This card may leave out some of the spec, so it can't be approved. Ask for the skill again, and a new card shows all of it.",
      question: { kind: "keep" },
    };
    const long = async () => {
      const inserted = await tx((trx) =>
        draftStore.insertDraft(trx, {
          ownerUserId: owner,
          channelType: "telegram",
          platformAddress: "1",
          spec: { ...skillSpec(), behaviour: "b".repeat(4_000) },
          idempotencyKey: "k1",
        }),
      );
      return inserted.draft;
    };

    it("isn't approved by an older card, which can still abandon it", async () => {
      const draft = await long();
      expect(await answer(codeOf(draft, "approve"), owner)).toEqual(CUT);
      expect(await statusOf(draft)).toBe("specifying");
      expect(wake).not.toHaveBeenCalled();
      expect(await answer(codeOf(draft, "abandon"), owner)).toMatchObject({ toast: "Abandoned" });
    });

    it("is approved by the card that shows all of it", async () => {
      const draft = await long();
      expect(await answer(`draft2:${draft.id}:approve:${draft.parkSeq}`, owner)).toMatchObject({
        toast: "Approved",
      });
    });

    it("says nothing of it to another user", async () => {
      const draft = await long();
      expect(await answer(codeOf(draft, "approve"), other)).not.toEqual(CUT);
      expect(await statusOf(draft)).toBe("specifying");
    });
  });

  it("says why a card can't act any more, and moves nothing", async () => {
    const draft = await seed(EXISTS);
    const noRetry = "Trying again can't help this draft. Abandon it.";
    expect(await answer(codeOf(draft, "retry"), owner)).toEqual(replaced(noRetry, noRetry));
    const earlier = "This card is out of date: the draft is stopped.";
    expect(await answer(`draft:${draft.id}:abandon:0`, owner)).toEqual(replaced(earlier, earlier));
    const gone = "This draft no longer exists.";
    expect(await answer(`draft:${TASK}:abandon:1`, owner)).toEqual(replaced(gone, gone));
    expect(await statusOf(draft)).toBe("blocked");
  });

  it("can't read a malformed code", async () => {
    expect(await answer(`draft:${TASK}:merge:1`, owner)).toBeNull();
    expect(await answer(`draft:${TASK}:approve`, owner)).toBeNull();
  });
});
