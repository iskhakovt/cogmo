/**
 * What a tick does with one due schedule, whether a task or a skill points at
 * it (design/scheduling.md → Fires → Lateness): {@link planFire} picks the slot,
 * and {@link advanceWithFire} writes its fire and moves the schedule on.
 */

import { ok, Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import {
  type AgentStore,
  type Lateness,
  MAX_MISSED_SLOTS,
  type ScheduleFire,
  type ScheduleKind,
} from "../store/index.js";
import { countRuns, latestRun, nextOccurrence } from "./cron.js";

/** The shortest `next_occurrence` deadline, from the tick's `now`. */
const DEADLINE_FLOOR_MS = 5 * 60_000;

/** A due schedule, with the timezone its cron is read in. */
export interface DueSchedule {
  kind: ScheduleKind;
  cron: string | null;
  timezone: string;
  nextRunAt: Date;
  lateness: Lateness;
}

/** A due schedule no fire can be planned for: its cron or its timezone does not parse. */
export interface UnreadableCron {
  cron: string;
  message: string;
}

/** The fire of one due schedule, and where the schedule goes from there. */
export interface PlannedFire {
  slot: Date;
  missedSlots: number;
  expiresAt: Date | null;
  nextRunAt: Date;
  /** The slot is the last. */
  disable: boolean;
}

/**
 * The fire a schedule due at `now` gets: a one-off's slot, or the latest
 * occurrence of a cron in `[nextRunAt, now]`, counting the earlier ones.
 */
export function planFire(due: DueSchedule, now: Date): Result<PlannedFire, UnreadableCron> {
  const { kind, cron, timezone, nextRunAt, lateness } = due;
  // One-off: fire and disable; `next_run_at` stays at the slot.
  if (kind === "one_off") {
    return ok({
      slot: nextRunAt,
      missedSlots: 0,
      expiresAt: deadline(lateness, { slot: nextRunAt, next: null, now }),
      nextRunAt,
      disable: true,
    });
  }
  if (cron === null) {
    // Unreachable given chk_schedules_cron; throwing beats advancing `next_run_at` to itself.
    throw new Error("a schedule has kind='recurring' but cron is null");
  }
  return Result.combine([latestRun(cron, timezone, now), nextOccurrence(cron, timezone, now)])
    .andThen(([latest, next]) => {
      // `next_run_at` is an occurrence at or before `now`, so the latest is never below it.
      const slot = latest !== null && latest.getTime() > nextRunAt.getTime() ? latest : nextRunAt;
      return countRuns(cron, timezone, {
        from: nextRunAt,
        before: slot,
        cap: MAX_MISSED_SLOTS,
      }).map((missedSlots) => ({
        slot,
        missedSlots,
        // The slot is the latest occurrence at or before `now`, so the next after it is `next`.
        expiresAt: deadline(lateness, { slot, next, now }),
        // With no occurrence after `now`, the slot is the last: disable at it.
        nextRunAt: next ?? slot,
        disable: next === null,
      }));
    })
    .mapErr(({ message }) => ({ cron, message }));
}

/**
 * Write the slot's fire and advance the schedule. Resolves to the fire when its
 * event is owed: on the keyed insert's insert arm alone, so a retried advance
 * owes nothing twice, and only for a fire not born past its deadline.
 */
export async function advanceWithFire(
  tx: Transaction,
  store: Pick<AgentStore, "insertOrRecoverFire" | "advanceSchedule">,
  scheduleId: string,
  fire: PlannedFire,
  now: Date,
): Promise<ScheduleFire | null> {
  const expired = fire.expiresAt !== null && fire.expiresAt.getTime() <= now.getTime();
  const written = await store.insertOrRecoverFire(tx, {
    scheduleId,
    scheduledFor: fire.slot,
    missedSlots: fire.missedSlots,
    expiresAt: fire.expiresAt,
    initial: expired ? { status: "expired", resolvedAt: now } : { status: "owed" },
  });
  await store.advanceSchedule(tx, scheduleId, {
    lastRunAt: fire.slot,
    nextRunAt: fire.nextRunAt,
    disable: fire.disable,
  });
  return written.kind === "inserted" && written.fire.status === "owed" ? written.fire : null;
}

/**
 * A fire's `expires_at` under its task's lateness: `next_occurrence`, the
 * later of the next occurrence after the slot and `now` plus five minutes
 * (the floor alone for a final slot); `grace`, the slot plus its seconds;
 * `none`, no cutoff.
 */
function deadline(
  lateness: Lateness,
  at: { slot: Date; next: Date | null; now: Date },
): Date | null {
  return match(lateness)
    .with({ kind: "next_occurrence" }, () => {
      const floor = at.now.getTime() + DEADLINE_FLOOR_MS;
      return new Date(at.next === null ? floor : Math.max(at.next.getTime(), floor));
    })
    .with({ kind: "grace" }, ({ seconds }) => new Date(at.slot.getTime() + seconds * 1000))
    .with({ kind: "none" }, () => null)
    .exhaustive();
}
