import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import type { SkillDraftRow, SkillDraftStore } from "../store/drafts.js";
import { type DraftView, readDraft } from "./read-draft.js";
import type { SkillDraftState } from "./state.js";

const AT = { id: "d", parkSeq: 2, attempt: 1 };
const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const POSTED = "2026-12-26T10:00:00.000Z";

function read(state: SkillDraftState | null) {
  const draftStore = mock<SkillDraftStore>();
  draftStore.getDraft.mockResolvedValue(
    state === null ? undefined : mock<SkillDraftRow>({ ...AT, status: state.status, state }),
  );
  return readDraft({ runInTx: fakeRunInTx, draftStore }, "d");
}

const authoring = { status: "authoring", findings: ["PLANTED"] } as const;
const awaiting = { status: "awaiting_approval", taskId: TASK, deployId: TASK } as const;

describe("readDraft", () => {
  it.each<[SkillDraftState | null, DraftView]>([
    [
      { status: "specifying", cardPostedAt: null },
      { kind: "deciding", cardOwed: true },
    ],
    [
      { status: "blocked", taskId: null, retry: null, cardPostedAt: POSTED },
      { kind: "deciding", cardOwed: false },
    ],
    [
      { ...awaiting, cardPostedAt: null },
      { kind: "awaiting_approval", cardOwed: true },
    ],
    [
      { ...authoring, findings: ["PLANTED"], taskId: null },
      { kind: "unstarted", at: { ...AT, status: "authoring" } },
    ],
    [
      { ...authoring, findings: ["PLANTED"], taskId: TASK },
      { kind: "writing", at: { ...AT, status: "authoring" } },
    ],
    [
      { status: "registering", taskId: TASK },
      { kind: "registering", at: { ...AT, status: "registering" } },
    ],
    [{ status: "live", taskId: TASK, deployId: TASK }, { kind: "ended" }],
    [{ status: "abandoned" }, { kind: "ended" }],
    [null, { kind: "gone" }],
  ])("reads %j as what it owes, with no text", async (state, view) => {
    expect(await read(state)).toEqual(view);
  });
});
