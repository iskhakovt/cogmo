import { ok, type Result } from "neverthrow";
import type { DraftEdgeDeps } from "./owe-wake.js";
import { type DraftTap, type DraftTapError, type TappedDraft, tapDraft } from "./tap-draft.js";

/** The spec card's Approve: `specifying` → `authoring`, which starts the first coding task. */
export function approveDraftSpec(
  deps: DraftEdgeDeps,
  tap: DraftTap,
): Promise<Result<TappedDraft, DraftTapError>> {
  return tapDraft(deps, tap, "specifying", () =>
    ok({ state: { status: "authoring", taskId: null, findings: [] } }),
  );
}
