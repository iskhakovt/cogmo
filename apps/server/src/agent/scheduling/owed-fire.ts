/**
 * What a task's admission and a skill's claim share: whether an `owed` fire
 * is too late to dispatch, and the write that resolves it, under the lock on
 * its schedule (design/scheduling.md → Fires → Admission).
 */

import { match } from "ts-pattern";
import type { FireTransition, ScheduleFire } from "../store/index.js";

/** Why an `owed` fire may not be dispatched any more, if so; the first match wins. */
export function tooLate(
  fire: Pick<ScheduleFire, "expiresAt" | "scheduledFor">,
  lastDispatchedFor: Date | null,
  now: Date,
): "expired" | "superseded" | null {
  if (fire.expiresAt !== null && fire.expiresAt.getTime() <= now.getTime()) return "expired";
  if (lastDispatchedFor !== null && lastDispatchedFor.getTime() >= fire.scheduledFor.getTime()) {
    return "superseded";
  }
  return null;
}

/**
 * A conditional write on a fire this transaction read as `owed`, under the
 * schedule's lock. A concurrent discard or sweep that commits after the snapshot
 * raises `40001` on the write, so matching no row is an invariant violation.
 */
export function assertTransitioned(outcome: FireTransition, id: string): void {
  match(outcome)
    .with({ kind: "transitioned" }, () => undefined)
    .with({ kind: "stale" }, () => {
      throw new Error(`fire ${id}: read as owed, written as not`);
    })
    .exhaustive();
}
