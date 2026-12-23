/**
 * The decisions behind `turnWorkflow`'s controls (design/turn-workflow.md →
 * Controls, Decide): `decide` at a safe point outside a pause, the answer an
 * abandon gets from Fail's verdict, and the answer a request still pending at
 * the run's end gets. Workflow-safe: pure functions and types only.
 */

import { match } from "ts-pattern";
import type { TurnStatusValue } from "../store/schema.js";
import type { FailTurnVerdict } from "./turn-activities.js";
import type { TurnControlAnswer, TurnControlSupersededBy } from "./turn-control.js";

/** `decide` outside a pause: rows 1, 3 and 4 of the Decide table, else go on. */
export type SafePointDecision =
  { kind: "terminal" } | { kind: "abandon" } | { kind: "interrupt" } | { kind: "go_on" };

/**
 * A terminal turn ends the run with no write; then a pending abandon fails it
 * `operator`; then a recorded interrupt stops it.
 */
export function decideAtSafePoint(at: {
  status: TurnStatusValue;
  abandonPending: boolean;
  interruptRequested: boolean;
}): SafePointDecision {
  return match(at.status)
    .returnType<SafePointDecision>()
    .with("completed", "interrupted", "failed", () => ({ kind: "terminal" }))
    .with("open", "paused", () => {
      if (at.abandonPending) return { kind: "abandon" };
      if (at.interruptRequested) return { kind: "interrupt" };
      return { kind: "go_on" };
    })
    .exhaustive();
}

/**
 * An abandon's answer from its Fail: `abandoned` when this write failed the
 * turn, found it failed by an earlier attempt (`superseded`), found no turn
 * under the key, or found the conversation gone; `superseded` by the status
 * of a turn another writer settled first, `interrupt` for an interrupted one.
 */
export function abandonAnswer(
  verdict: FailTurnVerdict | { kind: "conversation_not_found" },
): TurnControlAnswer {
  return match(verdict)
    .returnType<TurnControlAnswer>()
    .with(
      { kind: "armed" },
      { kind: "failed" },
      { kind: "no_turn" },
      { kind: "superseded" },
      { kind: "conversation_not_found" },
      () => ({ kind: "abandoned" }),
    )
    .with({ kind: "settled" }, ({ status }) => ({
      kind: "superseded",
      by: match(status)
        .returnType<TurnControlSupersededBy>()
        .with("completed", "failed", (settled) => settled)
        .with("interrupted", () => "interrupt")
        .exhaustive(),
    }))
    .exhaustive();
}

/**
 * What a request still pending when the run ends is superseded by: a
 * completed turn's completion, an interrupted turn's interrupt; otherwise a
 * failure, this run's or another writer's.
 */
export function supersededByEnd(
  outcome: "skipped" | "completed" | "interrupted" | "superseded" | "failed",
): TurnControlSupersededBy {
  return match(outcome)
    .returnType<TurnControlSupersededBy>()
    .with("completed", () => "completed")
    .with("interrupted", () => "interrupt")
    .with("skipped", "superseded", "failed", () => "failed")
    .exhaustive();
}
