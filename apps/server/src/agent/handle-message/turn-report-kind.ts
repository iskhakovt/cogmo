/**
 * The lane report's reading of a failed turn job (design/turn-workflow.md →
 * The lane report): the Fail kind a report's reason and failure type map to;
 * which kinds owe the failure notice (the `turns` kind table), the decision
 * the turn workflow, the report and the notice's binding share; and which of
 * Fail's verdicts send it, in the workflow's exit and in the report.
 * Workflow-safe: pure functions and types only.
 */

import { match } from "ts-pattern";
import type { FailureReason } from "../../temporal/flow/types.js";
import type { TurnFailureKindValue } from "../store/schema.js";
import { type FailTurnVerdict, type TurnFailKind, TurnFailKindSchema } from "./turn-activities.js";

/**
 * A cancelled or terminated job fails its turn with that kind. Any other
 * reason fails it with the failure's type when the type is a Fail kind, and
 * `internal` otherwise: the type is an open string, which reaches no row.
 */
export function reportFailKind(reason: FailureReason, failureType: string | null): TurnFailKind {
  return match(reason)
    .returnType<TurnFailKind>()
    .with("cancelled", "terminated", (kind) => kind)
    .with("failed", "timed_out", "lane_error", () => {
      const kind = TurnFailKindSchema.safeParse(failureType);
      return kind.success ? kind.data : "internal";
    })
    .exhaustive();
}

/**
 * Whether a turn failed with `kind` owes its conversation the failure notice:
 * every kind whose own rows wait for the next arrival. An `abandoned` turn's
 * rows its settlement wake retries, and a `rows_deleted` one has none.
 */
export function owesFailureNotice(kind: TurnFailureKindValue): boolean {
  return match(kind)
    .with(
      "internal",
      "bad_request",
      "auth",
      "billing",
      "provider_unavailable",
      "timed_out",
      "cancelled",
      "terminated",
      "operator",
      () => true,
    )
    .with("abandoned", "rows_deleted", "released", () => false)
    .exhaustive();
}

/**
 * Whether the workflow's exit sends the notice on Fail's verdict: for the
 * turn Fail failed, found failed by this write, or under no key, when `kind`
 * owes one, `cancelled` included; never for a turn another writer settled.
 */
export function exitOwesNotice(verdict: FailTurnVerdict["kind"], kind: TurnFailKind): boolean {
  return match(verdict)
    .with("armed", "failed", "no_turn", () => owesFailureNotice(kind))
    .with("settled", "superseded", () => false)
    .exhaustive();
}

/**
 * Whether the lane report sends the notice on Fail's verdict. A cancelled
 * job's turn was failed `cancelled` by the workflow's cancel exit, which sent
 * the notice, so its `failed` verdict is that write replayed. A cancelled or
 * terminated job with no turn failed nothing.
 */
export function reportOwesNotice(
  verdict: FailTurnVerdict["kind"],
  reason: FailureReason,
  kind: TurnFailKind,
): boolean {
  return match(verdict)
    .with("armed", () => true)
    .with("failed", () =>
      match(reason)
        .with("cancelled", () => false)
        .with("terminated", "failed", "timed_out", "lane_error", () => owesFailureNotice(kind))
        .exhaustive(),
    )
    .with("no_turn", () =>
      match(reason)
        .with("cancelled", "terminated", () => false)
        .with("failed", "timed_out", "lane_error", () => true)
        .exhaustive(),
    )
    .with("settled", "superseded", () => false)
    .exhaustive();
}
