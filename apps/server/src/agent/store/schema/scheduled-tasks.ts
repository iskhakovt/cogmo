import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";
import { jsonbZod, pk, ts } from "../../../db/helpers.js";
import { profiles } from "./profiles.js";
import { users } from "./users.js";

/**
 * `scheduled_tasks.kind` — recurrence discriminator. `recurring` rows carry a
 * non-null `cron` and re-advance `next_run_at` on every fire. `one_off` rows
 * carry `cron IS NULL` and flip `enabled = false` after firing; one whose
 * `last_run_at` is set is never due again and can't be re-enabled. See
 * design/scheduling.md → One-offs.
 */
export const scheduleKind = pgEnum("schedule_kind", ["recurring", "one_off"]);
export type ScheduleKindValue = (typeof scheduleKind.enumValues)[number];

/**
 * `scheduled_tasks.source` — authorship of the row. `agent` = an LLM tool
 * call (`schedule_task`), or a message a tick has the agent send about an
 * unreadable schedule; `wizard` = setup wizard's recurring-tasks step;
 * `manual` = direct psql / admin CLI insert. Used for audit, rate limits
 * per source, and UI grouping in `/schedules`.
 */
export const scheduleSource = pgEnum("schedule_source", ["agent", "wizard", "manual"]);
export type ScheduleSourceValue = (typeof scheduleSource.enumValues)[number];

/** Shortest and longest `grace`: five minutes, and a year. */
export const MIN_GRACE_SECONDS = 300;
export const MAX_GRACE_SECONDS = 31_536_000;

/**
 * `scheduled_tasks.lateness` — how late a fire may still run
 * (design/scheduling.md → Fires → Lateness): until the next occurrence after
 * its slot (recurring only, `chk_scheduled_tasks_lateness`), until the slot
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
 * User/agent-defined scheduled tasks. Source of truth for the
 * `schedule_task` / `list_tasks` / `remove_task` agent tools, the setup
 * wizard's recurring-tasks step (morning briefing and friends), and any
 * ingestion polling. The 1-min ticker (`scheduled-task-ticker`, a Temporal
 * cron) reads this table with `FOR UPDATE SKIP LOCKED`, advances
 * `next_run_at`, and writes one `scheduled_task_fires` row per due row with
 * its owed `agent/scheduled-task.fire`, in one tx. See design/scheduling.md →
 * Agent Self-Scheduling and Fires.
 *
 * `cron` is nullable: required for `kind='recurring'`, must be NULL for
 * `kind='one_off'`. The CHECK below pins this at the DB layer using
 * per-value implications (same shape as `image_providers.base_url`) so a
 * future third kind doesn't have to rewrite the constraint.
 *
 * `timezone` is an IANA tz string (e.g. `Europe/London`) — validated at the
 * tool boundary via `croner` + `Intl.DateTimeFormat`. The schedule fires
 * anchored to that tz, so DST transitions don't drift. `next_run_at` is
 * stored in UTC like every other timestamptz.
 *
 * `lateness` sets each fire's deadline. The tick fires one slot per due
 * task, the latest occurrence at or before `now`, and counts the earlier
 * ones it coalesces; the synthetic inbound states the slot and the count.
 */
export const scheduledTasks = pgTable(
  "scheduled_tasks",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id), // RESTRICT — deleting a profile fails if schedules still reference it
    // Whose words `prompt` holds, as in `messages.origin`. NULL: unknown.
    origin: text("origin"),
    kind: scheduleKind("kind").notNull(),
    cron: text("cron"), // NULL for kind='one_off', NOT NULL for kind='recurring' (CHECK enforced)
    timezone: text("timezone").notNull(), // IANA tz, validated at tool boundary
    prompt: text("prompt").notNull(), // replayed as user-role message into the agent loop on fire
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }), // null = never fired
    // The highest slot an admission dispatched; null = none yet. Outlives the
    // fires the sweep prunes (design/scheduling.md → Admission).
    lastDispatchedFor: timestamp("last_dispatched_for", { withTimezone: true }),
    enabled: boolean("enabled").notNull(),
    lateness: jsonbZod("lateness", LatenessSchema).notNull(),
    source: scheduleSource("source").notNull(),
    // Caller-supplied deterministic-per-request token. `schedule_task` runs
    // in an activity, so a crash between this row committing and the call's
    // result being recorded re-runs the handler — and a duplicate
    // schedule fires forever, unlike most tool duplicates. Null for callers
    // with no retry semantics (wizard, CLI, tests); Postgres's
    // NULL-not-equal unique semantics let those coexist.
    idempotencyKey: text("idempotency_key"),
    createdAt: ts(),
  },
  (t) => [
    unique("uniq_scheduled_tasks_idempotency_key").on(t.idempotencyKey),
    // Hot path: ticker `WHERE enabled AND next_run_at <= now() ORDER BY next_run_at`.
    index("idx_scheduled_tasks_due").on(t.enabled, t.nextRunAt),
    // List path: `/schedules` and `list_tasks` filter by user.
    index("idx_scheduled_tasks_user").on(t.userId, t.createdAt),
    check(
      "chk_scheduled_tasks_cron",
      // Per-value implications: each clause says "if kind = X then cron
      // satisfies Y." Adding a third kind is unconstrained until its own
      // clause is added — same convention as `image_providers.base_url`.
      sql`(${t.kind} <> 'recurring' OR ${t.cron} IS NOT NULL) AND (${t.kind} <> 'one_off' OR ${t.cron} IS NULL)`,
    ),
    // A one-off has no next occurrence to expire at.
    check(
      "chk_scheduled_tasks_lateness",
      sql`${t.kind} = 'recurring' OR ${t.lateness}->>'kind' <> 'next_occurrence'`,
    ),
  ],
);
