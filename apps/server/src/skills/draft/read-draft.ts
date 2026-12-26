import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { SkillDraftAt, SkillDraftStore } from "../store/drafts.js";

/** What a draft's status owes, as a pass of its workflow reads it: ids and flags, no text. */
export type DraftView =
  | { kind: "deciding"; cardOwed: boolean }
  | { kind: "awaiting_approval"; cardOwed: boolean }
  /** `at` is where a stage that keeps failing is parked from. */
  | { kind: "unstarted" | "writing" | "registering"; at: SkillDraftAt }
  | { kind: "ended" }
  /** No such row: a database that was reset. */
  | { kind: "gone" };

/** Read the draft for one pass of `skillDraftWorkflow`. */
export async function readDraft(
  deps: { runInTx: Transactor; draftStore: Pick<SkillDraftStore, "getDraft"> },
  draftId: string,
): Promise<DraftView> {
  const draft = await deps.runInTx((tx) => deps.draftStore.getDraft(tx, draftId));
  if (draft === undefined) return { kind: "gone" };
  const { id, status, parkSeq, attempt } = draft;
  const at = { id, status, parkSeq, attempt };
  return match(draft.state)
    .returnType<DraftView>()
    .with({ status: "specifying" }, { status: "blocked" }, ({ cardPostedAt }) => ({
      kind: "deciding",
      cardOwed: cardPostedAt === null,
    }))
    .with({ status: "awaiting_approval" }, ({ cardPostedAt }) => ({
      kind: "awaiting_approval",
      cardOwed: cardPostedAt === null,
    }))
    .with({ status: "authoring" }, ({ taskId }) => ({
      kind: taskId === null ? "unstarted" : "writing",
      at,
    }))
    .with({ status: "registering" }, () => ({ kind: "registering", at }))
    .with({ status: "live" }, { status: "abandoned" }, () => ({ kind: "ended" }))
    .exhaustive();
}
