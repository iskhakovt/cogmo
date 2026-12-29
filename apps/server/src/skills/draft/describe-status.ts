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
