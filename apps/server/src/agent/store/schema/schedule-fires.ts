import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";
import { schedules } from "./schedules.js";

/** Earlier slots one fire counts at most (`chk_schedule_fires_missed_slots`). */
export const MAX_MISSED_SLOTS = 1_000;

/** Where a fire is: waiting for its admission, or resolved one of two ways. */
export const scheduleFireStatus = pgEnum("schedule_fire_status", ["owed", "dispatched", "skipped"]);
export type ScheduleFireStatusValue = (typeof scheduleFireStatus.enumValues)[number];

/** Why a fire was skipped (design/scheduling.md → Fires → Transitions). */
export const scheduleFireSkipReason = pgEnum("schedule_fire_skip_reason", [
  "expired",
  "superseded",
  "no_reachable_channel",
  "discarded",
]);
export type ScheduleFireSkipReasonValue = (typeof scheduleFireSkipReason.enumValues)[number];

/**
 * One slot of one schedule (design/scheduling.md → Fires). The tick
 * writes it with the advance and its owed event, one admission of the task or
 * claim of the skill's run resolves it, and every delivery of the event reads what the first
 * committed. A skipped fire's one datum is its reason, so its per-state data
 * stays single columns under CHECKs.
 */
export const scheduleFires = pgTable(
  "schedule_fires",
  {
    id: pk(),
    scheduleId: uuid("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    // The slot, a UTC instant; with the task's or the skill's id, the event's id.
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    // Earlier slots coalesced into this one, capped at 1,000.
    missedSlots: integer("missed_slots").notNull(),
    status: scheduleFireStatus("status").notNull(),
    // Null = no cutoff.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Set iff `skipped` (chk_schedule_fires_skip_reason).
    skipReason: scheduleFireSkipReason("skip_reason"),
    // Set iff not `owed` (chk_schedule_fires_resolved).
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: ts(),
  },
  (t) => [
    // Written through ON CONFLICT DO UPDATE with a no-op SET.
    unique("uq_schedule_fires_slot").on(t.scheduleId, t.scheduledFor),
    index("schedule_fires_owed_idx").on(t.createdAt).where(sql`status = 'owed'`),
    check(
      "chk_schedule_fires_skip_reason",
      sql`(${t.status} = 'skipped') = (${t.skipReason} IS NOT NULL)`,
    ),
    check(
      "chk_schedule_fires_resolved",
      sql`(${t.status} <> 'owed') = (${t.resolvedAt} IS NOT NULL)`,
    ),
    check(
      "chk_schedule_fires_missed_slots",
      sql`${t.missedSlots} >= 0 AND ${t.missedSlots} <= ${sql.raw(String(MAX_MISSED_SLOTS))}`,
    ),
  ],
);
