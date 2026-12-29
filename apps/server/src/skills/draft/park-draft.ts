import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { SkillDraftAt, SkillDraftStore, SkillDraftTarget } from "../store/drafts.js";

/**
 * Stop a draft whose stage ran out of attempts, where the workflow read it:
 * Retry takes the same step again. False when it has moved, by a transition
 * the failed activity committed, or the owner's.
 */
export async function parkDraft(
  deps: { runInTx: Transactor; draftStore: Pick<SkillDraftStore, "getDraft" | "transitionDraft"> },
  at: SkillDraftAt,
): Promise<boolean> {
  return deps.runInTx(async (tx) => {
    const draft = await deps.draftStore.getDraft(tx, at.id);
    if (draft === undefined) return false;
    const target = match(draft.state)
      .returnType<SkillDraftTarget | null>()
      .with({ status: P.union("authoring", "registering") }, (state) => ({
        state: { status: "blocked", taskId: state.taskId, retry: state, cardPostedAt: null },
        blockedReason: "internal",
      }))
      .with(
        { status: P.union("specifying", "awaiting_approval", "blocked", "live", "abandoned") },
        () => null,
      )
      .exhaustive();
    if (target === null) return false;
    return (await deps.draftStore.transitionDraft(tx, at, target)).kind === "transitioned";
  });
}
