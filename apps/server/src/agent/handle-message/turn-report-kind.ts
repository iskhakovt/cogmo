/**
 * The lane report's reading of a failed turn job (design/turn-workflow.md →
 * The lane report): the Fail kind a report's reason and failure type map to;
 * and which kinds owe the failure notice (the `turns` kind table), the one
 * decision the turn workflow, the report and the notice's binding share.
 * Workflow-safe: pure functions and types only.
 */

import { match } from "ts-pattern";
import type { FailureReason } from "../../temporal/flow/types.js";
import type { TurnFailureKindValue } from "../store/schema.js";
import { type TurnFailKind, TurnFailKindSchema } from "./turn-activities.js";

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
      () => true,
    )
    .with("abandoned", "rows_deleted", () => false)
    .exhaustive();
}
