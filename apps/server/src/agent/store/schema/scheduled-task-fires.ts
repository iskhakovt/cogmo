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
import { scheduledTasks } from "./scheduled-tasks.js";

/** Earlier slots one fire counts at most (`chk_scheduled_task_fires_missed_slots`). */
export const MAX_MISSED_SLOTS = 1_000;

/** Where a fire is: waiting for its admission, or resolved one of two ways. */
export const scheduledTaskFireStatus = pgEnum("scheduled_task_fire_status", [
  "owed",
  "dispatched",
  "skipped",
]);
export type ScheduledTaskFireStatusValue = (typeof scheduledTaskFireStatus.enumValues)[number];

/** Why a fire was skipped (design/scheduling.md → Fires → Transitions). */
export const scheduledTaskFireSkipReason = pgEnum("scheduled_task_fire_skip_reason", [
  "expired",
  "superseded",
  "no_reachable_channel",
  "discarded",
]);
export type ScheduledTaskFireSkipReasonValue =
  (typeof scheduledTaskFireSkipReason.enumValues)[number];

/**
 * One slot of one scheduled task (design/scheduling.md → Fires). The tick
 * writes it with the advance and its owed `agent/scheduled-task.fire`, one
 * admission claims it, and every delivery of the event reads what the first
 * committed. A skipped fire's one datum is its reason, so its per-state data
 * stays single columns under CHECKs.
 */
export const scheduledTaskFires = pgTable(
  "scheduled_task_fires",
  {
    id: pk(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => scheduledTasks.id, { onDelete: "cascade" }),
    // The slot, a UTC instant; with the task id, the event's id.
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    // Earlier slots coalesced into this one, capped at 1,000.
    missedSlots: integer("missed_slots").notNull(),
    status: scheduledTaskFireStatus("status").notNull(),
    // Null = no cutoff.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Set iff `skipped` (chk_scheduled_task_fires_skip_reason).
    skipReason: scheduledTaskFireSkipReason("skip_reason"),
    // Set iff not `owed` (chk_scheduled_task_fires_resolved).
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: ts(),
  },
  (t) => [
    // Written through ON CONFLICT DO UPDATE with a no-op SET.
    unique("uq_scheduled_task_fires_slot").on(t.taskId, t.scheduledFor),
    index("scheduled_task_fires_owed_idx").on(t.createdAt).where(sql`status = 'owed'`),
    check(
      "chk_scheduled_task_fires_skip_reason",
      sql`(${t.status} = 'skipped') = (${t.skipReason} IS NOT NULL)`,
    ),
    check(
      "chk_scheduled_task_fires_resolved",
      sql`(${t.status} <> 'owed') = (${t.resolvedAt} IS NOT NULL)`,
    ),
    check(
      "chk_scheduled_task_fires_missed_slots",
      sql`${t.missedSlots} >= 0 AND ${t.missedSlots} <= ${sql.raw(String(MAX_MISSED_SLOTS))}`,
    ),
  ],
);
