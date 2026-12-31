import { index, pgEnum, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";
import { profiles } from "./profiles.js";
import { schedules } from "./schedules.js";
import { users } from "./users.js";

/**
 * `scheduled_tasks.source` — authorship of the row. `agent` = an LLM tool
 * call (`schedule_task`), or a message a tick has the agent send about an
 * unreadable schedule; `wizard` = setup wizard's recurring-tasks step;
 * `manual` = direct psql / admin CLI insert. Used for audit, rate limits
 * per source, and UI grouping in `/schedules`.
 */
export const scheduleSource = pgEnum("schedule_source", ["agent", "wizard", "manual"]);
export type ScheduleSourceValue = (typeof scheduleSource.enumValues)[number];

/**
 * User/agent-defined scheduled tasks: a prompt, whose it is, and the
 * `schedules` row that says when it fires. Source of truth for the
 * `schedule_task` / `list_tasks` / `remove_task` agent tools, the setup
 * wizard's recurring-tasks step (morning briefing and friends), and any
 * ingestion polling. See design/scheduling.md → Agent Self-Scheduling.
 */
export const scheduledTasks = pgTable(
  "scheduled_tasks",
  {
    id: pk(),
    // One schedule per task. Deleting the schedule deletes the task and its fires.
    scheduleId: uuid("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id), // RESTRICT — deleting a profile fails if schedules still reference it
    // Whose words `prompt` holds, as in `messages.origin`. NULL: unknown.
    origin: text("origin"),
    prompt: text("prompt").notNull(), // replayed as user-role message into the agent loop on fire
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
    unique("uniq_scheduled_tasks_schedule").on(t.scheduleId),
    unique("uniq_scheduled_tasks_idempotency_key").on(t.idempotencyKey),
    // List path: `/schedules` and `list_tasks` filter by user.
    index("idx_scheduled_tasks_user").on(t.userId, t.createdAt),
  ],
);
