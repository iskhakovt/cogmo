import { match } from "ts-pattern";
import type { ApprovePlanResult } from "./store/index.js";

/**
 * Whether clearing a task's plan gate should emit `coding/task/plan-approved`,
 * and which timestamp the event carries. Returns `null` when no event is owed.
 *
 * Three callers clear the gate: the plan run itself (profile
 * `coding_autoapprove_mode='on'`, or a trigger with no interactive gate), the
 * owner's approval in any channel (`approvePlan`), and the cutover re-arm
 * (`rearm-coding-tasks.ts`). Each has to answer the same question about a
 * stamp that is already there. Keeping the answer here is what stops them
 * from drifting apart.
 *
 * `already_approved` emits. It means an earlier attempt committed the stamp
 * and lost its follow-through: a result the engine never recorded, or a
 * `send` that threw after the transaction committed. The emit is the only
 * trigger of `coding-task-execute`, so treating a present stamp as proof the
 * handoff happened leaves a task holding a plan, a stamp and no execute run —
 * and no caller fails, so nothing reconciles it. A duplicate costs
 * nothing: the run's workflow id comes from the event id
 * `plan-approved-<taskId>`, which Temporal starts once within the namespace's
 * retention, and past it the execute claim is conditional on
 * `awaiting_approval`, so a second run finds the task moved on and stands
 * down. The event then carries the row's stored timestamp rather than
 * the caller's fresh one, so payload and row agree.
 *
 * `not_pending` and `not_found` owe nothing: the task was cancelled, moved on
 * under another run, or is gone.
 */
export function planGateEmission(
  result: ApprovePlanResult,
  mintedAt: Date,
): { approvedAt: string } | null {
  return match(result)
    .with({ kind: "approved" }, () => ({ approvedAt: mintedAt.toISOString() }))
    .with({ kind: "already_approved" }, (r) => ({ approvedAt: r.approvedAt.toISOString() }))
    .with({ kind: "not_pending" }, { kind: "not_found" }, () => null)
    .exhaustive();
}
