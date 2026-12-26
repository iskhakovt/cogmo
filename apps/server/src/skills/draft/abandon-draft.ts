import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { CodingStore } from "../../agent/coding/store/index.js";
import type { SkillDraftStatus } from "../store/drafts.js";
import { type DraftEdgeDeps, oweDraftWake } from "./owe-wake.js";
import type { SkillDraftState } from "./state.js";

export interface AbandonDraftDeps extends DraftEdgeDeps {
  codingStore: Pick<CodingStore, "cancelTaskIfActive">;
}

export interface AbandonDraftArgs {
  draftId: string;
  userId: string;
  /** A card's button ends only the park it was posted for; the command, whatever the draft does. */
  by: { kind: "card"; status: "specifying" | "blocked"; parkSeq: number } | { kind: "command" };
}

export type AbandonDraftError =
  | { kind: "not_found" }
  | { kind: "not_owner" }
  /** The draft has left the park the card was posted for, or has ended. */
  | { kind: "stale"; status: SkillDraftStatus }
  /** Its deploy waits for the owner, whose Deny comes first. */
  | { kind: "awaiting_approval" };

/** End a draft, cancelling the task that writes it in the same transaction. */
export async function abandonDraft(
  deps: AbandonDraftDeps,
  args: AbandonDraftArgs,
): Promise<Result<void, AbandonDraftError>> {
  const { by } = args;
  const outcome = await deps.runInTx(async (tx): Promise<Result<void, AbandonDraftError>> => {
    const draft = await deps.draftStore.getDraft(tx, args.draftId);
    if (draft === undefined) return err({ kind: "not_found" });
    if (draft.ownerUserId !== args.userId) return err({ kind: "not_owner" });
    if (by.kind === "card" && (draft.status !== by.status || draft.parkSeq !== by.parkSeq)) {
      return err({ kind: "stale", status: draft.status });
    }
    const refused = refusalAt(draft.status);
    if (refused !== null) return err(refused);
    const moved = await deps.draftStore.transitionDraft(tx, draft, {
      state: { status: "abandoned" },
    });
    if (moved.kind !== "transitioned") return err(moved);
    const taskId = taskOf(draft.state);
    // A task that has ended stays as it is.
    if (taskId !== null) await deps.codingStore.cancelTaskIfActive(tx, taskId, "user_cancelled");
    await oweDraftWake(tx, deps, { draftId: draft.id, cause: { kind: "abandon" } });
    return ok(undefined);
  });
  if (outcome.isOk()) void deps.relay.wake();
  return outcome;
}

/** Why a draft can't be abandoned where it is; null where it can. */
function refusalAt(status: SkillDraftStatus): AbandonDraftError | null {
  return match(status)
    .returnType<AbandonDraftError | null>()
    .with("specifying", "authoring", "registering", "blocked", () => null)
    .with("awaiting_approval", () => ({ kind: "awaiting_approval" }))
    .with("live", "abandoned", () => ({ kind: "stale", status }))
    .exhaustive();
}

/** The task a draft waits on, or stopped on. */
function taskOf(state: SkillDraftState): string | null {
  return match(state)
    .with(
      { status: "authoring" },
      { status: "registering" },
      { status: "awaiting_approval" },
      { status: "blocked" },
      { status: "live" },
      ({ taskId }) => taskId,
    )
    .with({ status: "specifying" }, { status: "abandoned" }, () => null)
    .exhaustive();
}
