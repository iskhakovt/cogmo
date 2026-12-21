/**
 * Agent tools for self-scheduling. The LLM calls these to schedule
 * future actions, list current schedules, and cancel one.
 *
 * All three tools delegate to `service.scheduling` (the per-conversation
 * scoped `SchedulingService`). Validation, cap enforcement, and timezone
 * defaulting live in the service, so the tools are dumb adapters that
 * parse Zod input, call the service, and format the result back into
 * LLM-readable text.
 *
 * A `SchedulingError` rejects the call with a short instructive message so
 * the LLM can self-correct from a single `tool_result` round-trip without
 * an infinite-retry loop (cf. openclaw#9283).
 */

import { ok } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import { MAX_GRACE_SECONDS, MIN_GRACE_SECONDS } from "../store/index.js";
import { defineTool, reject, type ToolRejection } from "../tools.js";
import type { CronValidationError } from "./cron.js";
import { MIN_CRON_INTERVAL_SECONDS } from "./cron.js";
import {
  MAX_PROMPT_LENGTH,
  type ScheduledTaskSummary,
  type SchedulingError,
} from "./scheduling-service.js";

// Strict at every level so an LLM hallucination (e.g. a `next_occurrence`
// lateness on a `one_off`, or any typo'd field) produces a Zod parse error
// rather than silently dropping the field. The error propagates back as a
// `tool_result` so the LLM self-corrects.

/** The refusal of an unknown key: `catchupMissed`, wherever it is, names `lateness`. */
const unknownKeys = {
  error: (issue: { code?: string; keys?: ReadonlyArray<string> }) =>
    issue.code === "unrecognized_keys" && issue.keys?.includes("catchupMissed") === true
      ? "catchupMissed is not supported: set schedule.lateness instead " +
        "({ kind: 'next_occurrence' } | { kind: 'grace', seconds } | { kind: 'none' })"
      : undefined,
};

const graceSchema = z
  .object({
    kind: z.literal("grace"),
    seconds: z
      .number()
      .int()
      .min(MIN_GRACE_SECONDS)
      .max(MAX_GRACE_SECONDS)
      .describe(
        `Seconds after the scheduled time the fire may still run, ${MIN_GRACE_SECONDS} to ${MAX_GRACE_SECONDS}.`,
      ),
  })
  .strict();
const noneSchema = z.object({ kind: z.literal("none") }).strict();
const nextOccurrenceSchema = z.object({ kind: z.literal("next_occurrence") }).strict();

const recurringSchema = z.strictObject(
  {
    kind: z.literal("recurring"),
    cron: z
      .string()
      .describe(
        "Standard 5-field cron expression (minute hour day-of-month month day-of-week). " +
          "Examples: '0 9 * * *' (every day at 09:00), '0 9 * * 1-5' (weekdays at 09:00), " +
          "'0 17 * * 5' (every Friday at 17:00). 6-field crons with seconds are not " +
          "supported — the minimum interval is one minute.",
      ),
    lateness: z
      .discriminatedUnion("kind", [nextOccurrenceSchema, graceSchema, noneSchema])
      .optional()
      .describe(
        "How late a fire may still run after an outage. Missed occurrences always " +
          "coalesce into one fire, for the latest, which states how many it replaced. " +
          "'next_occurrence' (default): until the next occurrence, at least five minutes. " +
          "'grace': until the scheduled time plus `seconds`. 'none': however late.",
      ),
  },
  unknownKeys,
);

const oneOffSchema = z.strictObject(
  {
    kind: z.literal("one_off"),
    runAt: z
      .string()
      .describe(
        "Future ISO 8601 timestamp with an explicit timezone marker. " +
          "Examples: '2026-06-01T15:00:00Z' (UTC), '2026-06-01T15:00:00+01:00' " +
          "(with offset). A bare local string like '2026-06-01T15:00:00' is rejected " +
          "because the timezone would be ambiguous.",
      ),
    lateness: z
      .discriminatedUnion("kind", [graceSchema, noneSchema])
      .optional()
      .describe(
        "How late the fire may still run. 'none' (default): however late. " +
          "'grace': until runAt plus `seconds`, for a reminder worthless once late.",
      ),
  },
  unknownKeys,
);

const scheduleTaskSchema = z.strictObject(
  {
    schedule: z.discriminatedUnion("kind", [recurringSchema, oneOffSchema]),
    prompt: z
      .string()
      .min(1)
      .max(MAX_PROMPT_LENGTH)
      .describe(
        "The prompt to run when the task fires. Treated as a user-role message into " +
          "the agent loop with the scheduled-for timestamp embedded, so the model " +
          "knows it's running on a schedule and what it was supposed to do. " +
          `Max ${MAX_PROMPT_LENGTH} characters.`,
      ),
    timezone: z
      .string()
      .optional()
      .describe(
        "IANA timezone for cron interpretation (e.g. 'Europe/London', 'America/New_York'). " +
          "Optional — defaults to the user's configured timezone. For one-off tasks, " +
          "this is only used for display in `list_tasks`; the runAt instant itself " +
          "carries the timezone via its offset marker.",
      ),
  },
  unknownKeys,
);

export const scheduleTask = defineTool({
  name: "schedule_task",
  description:
    "Schedule a future action to run on a cron schedule or at a specific timestamp. " +
    "The action re-enters the agent loop as a user-role message containing the prompt " +
    "you provide, delivered to whatever channel the user is currently online on. " +
    "Use this for reminders, recurring check-ins, scheduled briefings, and any " +
    "agent-initiated nudge. Cancel via `remove_task`, view via `list_tasks`. " +
    // The offline-drop behavior is load-bearing for what the LLM should
    // promise the user. Surface it so "I'll remind you in 5 min" doesn't
    // imply guaranteed delivery if the user is about to close the chat.
    "Note: fires are only delivered when the user has an active channel session " +
    "for this profile. If the user is offline at fire time, the fire is logged " +
    "but NOT delivered — there's no retry and no catch-up on next sign-in. " +
    "Tell the user this if a reminder time is at risk of being offline.",
  // Durable: INSERTs a scheduled_tasks row. Non-durable it re-inserts a
  // duplicate task on every step boundary after the call — the user would
  // get N reminders for one request.
  durable: true,
  // Retry safe: a retry dedups on `scheduled_tasks.idempotency_key`.
  retry: "safe",
  schema: scheduleTaskSchema,
  handler: async (input, service, ctx) => {
    if (!service.scheduling) return reject(SCHEDULING_UNAVAILABLE);
    const args =
      input.schedule.kind === "recurring"
        ? ({
            kind: "recurring" as const,
            cron: input.schedule.cron,
            prompt: input.prompt,
            ...(input.timezone !== undefined && { timezone: input.timezone }),
            ...(input.schedule.lateness !== undefined && { lateness: input.schedule.lateness }),
          } as const)
        : ({
            kind: "one_off" as const,
            runAt: input.schedule.runAt,
            prompt: input.prompt,
            ...(input.timezone !== undefined && { timezone: input.timezone }),
            ...(input.schedule.lateness !== undefined && { lateness: input.schedule.lateness }),
          } as const);

    ctx?.signal.throwIfAborted();
    // Durability covers replay; the key covers the crash between the row
    // committing and Inngest recording the step result. A duplicate schedule
    // is the worst kind of duplicate side effect — it fires on every tick
    // from then on, and only an explicit `remove_task` stops it.
    const result = await service.scheduling.create(
      args,
      ...(ctx !== undefined ? ([`schedule_task:${ctx.idempotencyKey}`] as const) : []),
    );
    return result
      .map(({ id, nextRunAt }) => `Scheduled task ${id}. First fire: ${nextRunAt.toISOString()}.`)
      .mapErr(schedulingRejection);
  },
});

const listTasksSchema = z.object({});

export const listTasks = defineTool({
  name: "list_tasks",
  description:
    "List all scheduled tasks for the user, including disabled ones. Use to find " +
    "task ids for `remove_task`, or to answer the user's 'what's scheduled?' " +
    "question. Returns a numbered list with id, schedule, prompt, next fire, " +
    "and enabled state.",
  // Durable: re-executed on a later step boundary after a same-turn
  // `schedule_task` or `remove_task`, or after a tick advanced a next fire, a
  // non-durable handler would record tasks the model never saw.
  durable: true,
  // Retry safe: a read.
  retry: "safe",
  sideEffectful: false,
  schema: listTasksSchema,
  handler: async (_input, service) => {
    if (!service.scheduling) return reject(SCHEDULING_UNAVAILABLE);
    const tasks = await service.scheduling.list();
    return ok(tasks.length === 0 ? "No scheduled tasks." : formatTaskList(tasks));
  },
});

const removeTaskSchema = z.object({
  // `.uuid()` here rejects non-UUID strings at the tool boundary
  // (before the DB hit). Without it, `getScheduledTask`'s WHERE
  // against a uuid column raises PG 22P02 invalid_text_representation,
  // which escapes the Result envelope and surfaces to the LLM as a
  // raw exception.
  id: z
    .string()
    .uuid()
    .describe("The scheduled task id (from `list_tasks` or `schedule_task` output)."),
});

export const removeTask = defineTool({
  name: "remove_task",
  description:
    "Cancel a scheduled task by id. Permanent — there's no undo. Get the id from " +
    "`list_tasks`. Returns success or a clear error if the task didn't exist or " +
    "belongs to another user.",
  // Durable: a destructive DB write; exactly-once keeps the recorded
  // tool_result stable ("removed" on the boundary where it ran, instead of
  // "not found" from a later boundary's re-execution).
  durable: true,
  // Retry safe: removing the same task converges.
  retry: "safe",
  schema: removeTaskSchema,
  handler: async (input, service) => {
    if (!service.scheduling) return reject(SCHEDULING_UNAVAILABLE);
    const result = await service.scheduling.remove(input.id);
    return result.map(() => `Removed task ${input.id}.`).mapErr(schedulingRejection);
  },
});

export const schedulingTools = [scheduleTask, listTasks, removeTask];

const SCHEDULING_UNAVAILABLE = "Scheduling is not available in this conversation.";

/** The rejection the model reads for a `SchedulingError`. */
function schedulingRejection(error: SchedulingError): ToolRejection {
  const message = match(error)
    .with({ kind: "validation" }, (e) => `invalid schedule: ${formatCronValidationError(e.cause)}`)
    .with({ kind: "invalid_run_at" }, (e) => `invalid runAt '${e.runAt}'. ${e.message}`)
    .with(
      { kind: "invalid_grace" },
      (e) =>
        `grace of ${e.seconds}s is out of range: use a whole number of seconds from ${e.minSeconds} to ${e.maxSeconds}.`,
    )
    .with(
      { kind: "prompt_too_long" },
      (e) =>
        `prompt is ${e.length} characters but max is ${e.maxLength}. ` +
        "Shorten the prompt — the model gets context from conversation history when the fire lands, so the prompt only needs to be the trigger instruction.",
    )
    .with(
      { kind: "task_cap_exceeded" },
      (e) =>
        `you've hit the scheduled-task cap (${e.current}/${e.limit}). ` +
        "Remove an unused task with `remove_task` before scheduling another.",
    )
    .with({ kind: "not_found" }, (e) => `no scheduled task with id '${e.id}' found for this user.`)
    .exhaustive();
  return { message };
}

function formatCronValidationError(err: CronValidationError): string {
  return match(err)
    .with(
      { kind: "unsupported_field_count" },
      (e) =>
        `cron expression has ${e.got} field(s), expected ${e.expected}. ` +
        "Use a standard 5-field cron — minute hour day-of-month month day-of-week.",
    )
    .with(
      { kind: "invalid_timezone" },
      (e) =>
        `timezone '${e.timezone}' is not recognised. Use an IANA name like ` +
        "'Europe/London', 'America/New_York', or 'UTC'.",
    )
    .with({ kind: "malformed" }, (e) => `cron expression is malformed: ${e.message}`)
    .with(
      { kind: "interval_too_short" },
      (e) =>
        `cron fires every ${e.periodSeconds}s, but the minimum allowed interval ` +
        `is ${e.minSeconds}s (${MIN_CRON_INTERVAL_SECONDS}). Widen the schedule.`,
    )
    .with(
      { kind: "no_next_occurrence" },
      () => "cron expression has no future occurrence (year-range exhausted).",
    )
    .exhaustive();
}

/**
 * Render a list of scheduled tasks for the LLM. One line per task with
 * the full id, kind/schedule, prompt preview, next fire, and enabled
 * state. The full id is included so the LLM can copy it directly into
 * `remove_task` without a separate lookup.
 *
 * Format guidelines applied:
 *  - Sorted by `nextRunAt` ascending so "what fires next" reads top-down.
 *    Disabled rows sink to the end (their `nextRunAt` is frozen at the
 *    last fire time and isn't meaningful for ordering).
 *  - ISO timestamps for `nextRunAt` so the LLM can do exact-date math.
 *  - Truncate prompts at 80 chars so a list of 50 tasks doesn't blow
 *    the context budget on prompt repetition.
 */
function formatTaskList(tasks: ReadonlyArray<ScheduledTaskSummary>): string {
  // Re-sort here (store returns newest-first by createdAt) so the LLM
  // sees what fires next at the top. Secondary sort is "enabled before
  // disabled" — a disabled row's `nextRunAt` is the last-fired time, not
  // upcoming, so disabled rows sink to the end regardless of timestamp.
  const sorted = [...tasks].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.nextRunAt.getTime() - b.nextRunAt.getTime();
  });
  const header = `You have ${tasks.length} scheduled task${tasks.length === 1 ? "" : "s"}:`;
  const lines = sorted.map((t, i) => {
    const schedule =
      t.kind === "recurring" ? `cron '${t.cron}' (${t.timezone})` : `one-off (${t.timezone})`;
    const promptPreview = t.prompt.length > 80 ? `${t.prompt.slice(0, 77)}...` : t.prompt;
    const state = t.enabled ? "enabled" : "disabled";
    return `${i + 1}. [${t.id}] ${schedule} — '${promptPreview}' — next: ${t.nextRunAt.toISOString()} (${state}).`;
  });
  return [header, ...lines].join("\n");
}
