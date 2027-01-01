import { match } from "ts-pattern";
import type { SkillDraftStatus } from "../store/drafts.js";

const DESCRIPTIONS: Readonly<Record<SkillDraftStatus, string>> = {
  specifying: "waiting for you to approve what it may do",
  authoring: "being written",
  registering: "being checked",
  awaiting_approval: "ready, waiting for your approval",
  blocked: "stopped",
  live: "live",
  abandoned: "abandoned",
};

/** Where a draft is, to its owner. */
export function describeDraftStatus(status: SkillDraftStatus): string {
  return DESCRIPTIONS[status];
}

/** Why a draft can't be decided where it is, by its card or by `/skills`. */
export function describeDraftRefusal(
  error:
    | { kind: "not_found" }
    | { kind: "stale"; status: SkillDraftStatus }
    | { kind: "awaiting_approval" },
): string {
  return match(error)
    .with({ kind: "not_found" }, () => "This draft no longer exists.")
    .with(
      { kind: "stale" },
      ({ status }) => `This card is out of date: the draft is ${describeDraftStatus(status)}.`,
    )
    .with(
      { kind: "awaiting_approval" },
      () => "The finished skill waits for your approval. Deny it first, then abandon the draft.",
    )
    .exhaustive();
}
