/**
 * The lane report's reading of a failed turn job (design/turn-workflow.md →
 * The lane report): the Fail kind a report's reason and failure type map to,
 * and which kinds owe the failure notice (the `turns` kind table).
 * Workflow-safe: pure functions and types only, so the report's workflow and
 * its use case share them.
 */

import { match } from "ts-pattern";
import type { FailureReason } from "../../temporal/flow/types.js";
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

/** Whether a turn failed with `kind` owes its conversation the failure notice. */
export function owesFailureNotice(kind: TurnFailKind): boolean {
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
    .with("abandoned", () => false)
    .exhaustive();
}
