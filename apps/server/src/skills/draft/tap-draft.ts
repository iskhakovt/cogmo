import { err, ok, type Result } from "neverthrow";
import type { SkillDraftRow, SkillDraftStatus, SkillDraftTarget } from "../store/drafts.js";
import { type DraftEdgeDeps, oweDraftWake } from "./owe-wake.js";

/** A card's button: the park it was posted for, and who tapped. */
export interface DraftTap {
  draftId: string;
  parkSeq: number;
  userId: string;
}

/** The draft a tap moved, as its answer names it. */
export interface TappedDraft {
  skillName: string;
}

export type DraftTapError =
  | { kind: "not_found" }
  | { kind: "not_owner" }
  /** The draft has left the park the card was posted for. */
  | { kind: "stale"; status: SkillDraftStatus }
  /** Trying again can't help this draft. */
  | { kind: "no_retry" };

/**
 * Leave a park by a button that buys the next step: `next` is where the
 * draft goes, or why it can't. Owes the wake in the same transaction.
 */
export async function tapDraft(
  deps: DraftEdgeDeps,
  tap: DraftTap,
  from: SkillDraftStatus,
  next: (draft: SkillDraftRow) => Result<SkillDraftTarget, DraftTapError>,
): Promise<Result<TappedDraft, DraftTapError>> {
  const outcome = await deps.runInTx(async (tx): Promise<Result<TappedDraft, DraftTapError>> => {
    const draft = await deps.draftStore.getDraft(tx, tap.draftId);
    if (draft === undefined) return err({ kind: "not_found" });
    if (draft.ownerUserId !== tap.userId) return err({ kind: "not_owner" });
    if (draft.status !== from || draft.parkSeq !== tap.parkSeq) {
      return err({ kind: "stale", status: draft.status });
    }
    const target = next(draft);
    if (target.isErr()) return err(target.error);
    const moved = await deps.draftStore.transitionDraft(tx, draft, target.value);
    if (moved.kind !== "transitioned") return err(moved);
    await oweDraftWake(tx, deps, {
      draftId: draft.id,
      cause: { kind: "tap", parkSeq: tap.parkSeq },
    });
    return ok({ skillName: draft.skillName });
  });
  if (outcome.isOk()) void deps.relay.wake();
  return outcome;
}
