import { err, ok, type Result } from "neverthrow";
import type { DraftEdgeDeps } from "./owe-wake.js";
import { type DraftTap, type DraftTapError, type TappedDraft, tapDraft } from "./tap-draft.js";

/** The stuck card's Retry: `blocked` → the state it stopped in. */
export function retryDraft(
  deps: DraftEdgeDeps,
  tap: DraftTap,
): Promise<Result<TappedDraft, DraftTapError>> {
  return tapDraft(deps, tap, "blocked", ({ state }) =>
    state.status === "blocked" && state.retry !== null
      ? ok({ state: state.retry })
      : err({ kind: "no_retry" }),
  );
}
