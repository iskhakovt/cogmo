import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { CodingStore } from "../../agent/coding/store/index.js";
import { type AbandonDraftError, abandonDraft } from "../../skills/draft/abandon-draft.js";
import { approveDraftSpec } from "../../skills/draft/approve-draft-spec.js";
import type { DraftCardTap } from "../../skills/draft/draft-keyboard.js";
import type { DraftEdgeDeps } from "../../skills/draft/owe-wake.js";
import { retryDraft } from "../../skills/draft/retry-draft.js";
import type { DraftTapError, TappedDraft } from "../../skills/draft/tap-draft.js";
import type {
  SkillDraftBlockedReason,
  SkillDraftStatus,
  SkillDraftStore,
} from "../../skills/store/drafts.js";
import type { TransportError } from "../transport-error.js";
import type { TransportContext } from "./context.js";

/** An open draft, as `/skills` lists it. */
export interface SkillDraftListEntry {
  name: string;
  status: SkillDraftStatus;
  /** Why it stopped; null unless it is `blocked`. */
  blockedReason: SkillDraftBlockedReason | null;
  /** Approved, and its coding task hasn't started: another one may hold the skills repo's slot. */
  queued: boolean;
  /** When it came to this status, or got its task. */
  since: Date;
}

/** What its owner does with a skill draft: the cards' buttons and `/skills` (design/skill-drafts.md). */
export interface SkillDraftsNamespace {
  /** A card's button, by the park the card was posted for. */
  tap(tap: DraftCardTap, platformUserHandle: string): Promise<Result<TappedDraft, TransportError>>;
  /** Abandon the caller's open draft of `name`, whatever it does but wait for the deploy's approval. */
  abandon(platformUserHandle: string, name: string): Promise<Result<TappedDraft, TransportError>>;
  /** The caller's open drafts, by name. */
  list(platformUserHandle: string): Promise<Result<readonly SkillDraftListEntry[], TransportError>>;
}

export function createSkillDrafts(
  ctx: Omit<TransportContext, "agentStore"> &
    Omit<DraftEdgeDeps, "draftStore"> & {
      draftStore: SkillDraftStore | undefined;
      codingStore: CodingStore | undefined;
    },
): SkillDraftsNamespace {
  const { channelId, runInTx, transportStore, draftStore, codingStore } = ctx;
  /** The edges' deps, and the caller; an error where drafts aren't wired or the caller is unknown. */
  async function begin(handle: string) {
    if (draftStore === undefined || codingStore === undefined) {
      return err({ code: "skills_disabled" as const });
    }
    const user = await runInTx((tx) => transportStore.resolveUser(tx, channelId, handle));
    if (user === undefined) return err({ code: "identity_rejected" as const });
    return ok({ deps: { ...ctx, draftStore, codingStore }, userId: user.userId });
  }

  return {
    async tap({ draftId, parkSeq, action }, handle) {
      const begun = await begin(handle);
      if (begun.isErr()) return err(begun.error);
      const { deps, userId } = begun.value;
      const tap = { draftId, parkSeq, userId };
      const tapped = await match(action)
        .returnType<Promise<Result<TappedDraft, DraftTapError | AbandonDraftError>>>()
        .with("approve", () => approveDraftSpec(deps, tap))
        .with("retry", () => retryDraft(deps, tap))
        .with("abandon", () =>
          abandonDraft(deps, { draftId, userId, by: { kind: "card", parkSeq } }),
        )
        .exhaustive();
      return tapped.mapErr((error) => transportErrorOf(draftId, error));
    },

    async abandon(handle, name) {
      const begun = await begin(handle);
      if (begun.isErr()) return err(begun.error);
      const { deps, userId } = begun.value;
      const draft = await runInTx((tx) => deps.draftStore.getOpenDraftByName(tx, name));
      if (draft === undefined) return err({ code: "skill_draft_none_open", name });
      const ended = await abandonDraft(deps, {
        draftId: draft.id,
        userId,
        by: { kind: "command" },
      });
      return ended.mapErr((error) => transportErrorOf(draft.id, error));
    },

    async list(handle) {
      const begun = await begin(handle);
      if (begun.isErr()) return err(begun.error);
      const { deps, userId } = begun.value;
      const drafts = await runInTx((tx) => deps.draftStore.listOpenDrafts(tx, userId));
      return ok(
        drafts.map(({ skillName, status, state, blockedReason, transitionedAt }) => ({
          name: skillName,
          status,
          blockedReason,
          queued: state.status === "authoring" && state.taskId === null,
          since: transitionedAt,
        })),
      );
    },
  };
}

function transportErrorOf(
  draftId: string,
  error: DraftTapError | AbandonDraftError,
): TransportError {
  return match(error)
    .returnType<TransportError>()
    .with({ kind: "not_found" }, () => ({ code: "skill_draft_not_found", draftId }))
    .with({ kind: "not_owner" }, () => ({
      code: "access_denied",
      reason: "only whoever asked for this skill can decide on it",
    }))
    .with({ kind: "stale" }, ({ status }) => ({ code: "skill_draft_moved_on", status }))
    .with({ kind: "no_retry" }, () => ({ code: "skill_draft_no_retry" }))
    .with({ kind: "awaiting_approval" }, () => ({ code: "skill_draft_deploy_pending" }))
    .exhaustive();
}
