import { sql } from "drizzle-orm";
import { boolean, check, index, pgEnum, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { z } from "zod";
import { jsonbZod, pk, ts } from "../../../db/helpers.js";

/**
 * `schedules.kind` — recurrence discriminator. `recurring` rows carry a
 * non-null `cron` and re-advance `next_run_at` on every fire. `one_off` rows
 * carry `cron IS NULL` and flip `enabled = false` after firing; one whose
 * `last_run_at` is set is never due again and can't be re-enabled. See
 * design/scheduling.md → One-offs.
 */
export const scheduleKind = pgEnum("schedule_kind", ["recurring", "one_off"]);
export type ScheduleKindValue = (typeof scheduleKind.enumValues)[number];

/** Shortest and longest `grace`: five minutes, and a year. */
export const MIN_GRACE_SECONDS = 300;
export const MAX_GRACE_SECONDS = 31_536_000;

/**
 * `schedules.lateness` — how late a fire may still run
 * (design/scheduling.md → Fires → Lateness): until the next occurrence after
 * its slot (recurring only, `chk_schedules_lateness`), until the slot
 * plus `seconds`, or with no cutoff.
 */
export const LatenessSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("next_occurrence") }),
  z.strictObject({
    kind: z.literal("grace"),
    seconds: z.number().int().min(MIN_GRACE_SECONDS).max(MAX_GRACE_SECONDS),
  }),
  z.strictObject({ kind: z.literal("none") }),
]);
export type Lateness = z.infer<typeof LatenessSchema>;

/**
 * When something is due and how late it may start: what a scheduled task or a
 * skill points at (design/scheduling.md → Pattern). Each kind has a ticker,
 * which locks its due rows and skips those already locked, advances `next_run_at`,
 * and writes one `schedule_fires` row per due row with its owed event, in one
 * transaction. The tick fires one slot per due row, the latest occurrence at or
 * before `now`, and counts the earlier ones it coalesces.
 */
export const schedules = pgTable(
  "schedules",
  {
    id: pk(),
    kind: scheduleKind("kind").notNull(),
    cron: text("cron"), // NULL for kind='one_off', NOT NULL for kind='recurring' (CHECK enforced)
    // IANA tz, validated where the schedule is made. The occurrences are
    // anchored to it, so DST transitions don't drift. NULL = the server's
    // `USER_TIMEZONE`, whatever it is at each tick, which a skill's schedule follows.
    timezone: text("timezone"),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }), // null = never fired
    // The highest slot an admission dispatched; null = none yet. Outlives the
    // fires the sweep prunes (design/scheduling.md → Admission).
    lastDispatchedFor: timestamp("last_dispatched_for", { withTimezone: true }),
    enabled: boolean("enabled").notNull(),
    lateness: jsonbZod("lateness", LatenessSchema).notNull(),
    createdAt: ts(),
  },
  (t) => [
    // Hot path: ticker `WHERE enabled AND next_run_at <= now() ORDER BY next_run_at`.
    index("idx_schedules_due").on(t.enabled, t.nextRunAt),
    check(
      "chk_schedules_cron",
      // Per-value implications: each clause says "if kind = X then cron
      // satisfies Y." Adding a third kind is unconstrained until its own
      // clause is added — same convention as `image_providers.base_url`.
      sql`(${t.kind} <> 'recurring' OR ${t.cron} IS NOT NULL) AND (${t.kind} <> 'one_off' OR ${t.cron} IS NULL)`,
    ),
    // A one-off has no next occurrence to expire at.
    check(
      "chk_schedules_lateness",
      sql`${t.kind} = 'recurring' OR ${t.lateness}->>'kind' <> 'next_occurrence'`,
    ),
  ],
);
