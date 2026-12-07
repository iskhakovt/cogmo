/**
 * Scheduled-task ticker. A one-minute Temporal Schedule runs
 * `scheduledTaskTickerWorkflow` (`ticker.workflow.ts`), whose one activity:
 *
 *   1. Locks every enabled `scheduled_tasks` row whose `next_run_at <= now()`
 *      via `FOR UPDATE SKIP LOCKED`, so a tick that overlaps another
 *      transaction doesn't double-pick a row.
 *   2. For each row: computes the next occurrence in the user's tz (or
 *      flips `enabled=false` for one-offs) and writes both back.
 *   3. Records one `agent/scheduled-task.fire` per row as an owed event, id
 *      `${taskId}:${scheduledFor}` from the row, in the same transaction
 *      (design/owed-events.md), and wakes the relay after the commit.
 *
 * An advance that commits keeps its fires whatever happens to the activity
 * afterwards: the relay publishes them, and a retry finds the rows advanced
 * and records nothing.
 *
 * Catch-up semantics:
 *   - `catchup_missed = false` (default): on missed ticks, fire once
 *     with the row's stale `next_run_at` and then skip the row's
 *     `next_run_at` forward to the first occurrence after `now()`. One
 *     fire per outage window. The fire handler reads `scheduledFor`
 *     from the event so the model can be self-aware about lateness.
 *   - `catchup_missed = true`: advance one occurrence per tick. A 3-day
 *     outage on a daily cron drains over 3 minutes (3 fires). Correct
 *     but possibly noisy — the column is opt-in for that reason.
 *
 * One-off rows (`kind = 'one_off'`) fire once, then `enabled` flips to
 * `false`; `next_run_at` is left untouched (no recurrence to advance
 * to). Future re-enabling would re-fire — that's intentional, since
 * `remove_task` is the path for "never fire again."
 *
 * See design/scheduling.md → Agent Self-Scheduling.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { buildScheduledTaskFireEvent, type ScheduledTaskFireData } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import { defineFunction } from "../../temporal/flow/define.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { AgentStore, ScheduledTask } from "../store/index.js";
import { computeNextRun } from "./cron.js";

/**
 * Hard cap on rows picked per tick. Personal-scale single-user usage is
 * dozens-not-hundreds, so 100 is generous; the cap bounds the transaction
 * and the owed events it records.
 */
const TICK_BATCH_SIZE = 100;

export const scheduledTaskTickerFunction = defineFunction({
  id: "scheduled-task-ticker",
  workflowType: "scheduledTaskTickerWorkflow",
  cron: { schedule: "* * * * *", paused: false },
});

export interface SchedulingTickerDeps {
  runInTx: Transactor;
  store: Pick<AgentStore, "lockDueScheduledTasks" | "advanceScheduledTask">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  /** Override for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
  /** Override for tests to inject a smaller batch size. */
  batchSize?: number;
}

export interface SchedulingTickerActivities {
  /** How many rows the tick advanced, each fire owed. */
  advanceDueScheduledTasks(): Promise<{ picked: number }>;
}

export function createSchedulingTickerActivities(
  deps: SchedulingTickerDeps,
): SchedulingTickerActivities {
  return { advanceDueScheduledTasks: () => advanceDueScheduledTasks(deps) };
}

/**
 * Lock the due rows, advance each, and owe their fires in lock order: one
 * transaction, so a failure leaves every row due and nothing owed.
 */
async function advanceDueScheduledTasks(deps: SchedulingTickerDeps): Promise<{ picked: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const batchSize = deps.batchSize ?? TICK_BATCH_SIZE;

  const picked = await deps.runInTx(async (tx) => {
    const due = await deps.store.lockDueScheduledTasks(tx, { now, limit: batchSize });
    if (due.length === 0) return 0;
    for (const row of due) {
      await deps.store.advanceScheduledTask(tx, row.id, computeAdvance(row, now));
    }
    const recorded = await deps.owedEvents.record(
      tx,
      due.map((row) => buildScheduledTaskFireEvent(firePayload(row))),
    );
    for (const outcome of recorded) {
      match(outcome)
        .with({ kind: "owed" }, () => undefined)
        // An earlier record under this id waits for an operator; the advance stands.
        .with({ kind: "refused" }, ({ eventId, reason }) =>
          logger.warn({ eventId, reason }, "owed scheduled-task fire is refused"),
        )
        .exhaustive();
    }
    return due.length;
  });

  if (picked > 0) void deps.relay.wake();
  return { picked };
}

function firePayload(row: ScheduledTask): ScheduledTaskFireData {
  return {
    taskId: row.id,
    userId: row.userId,
    profileId: row.profileId,
    // The scheduled-for ts is the row's *original* fire time, not `now()` —
    // so the fire handler can render "this was meant for 09:00, it's now
    // 10:30" when the ticker is late after an outage.
    scheduledFor: row.nextRunAt.toISOString(),
    prompt: row.prompt,
  };
}

function computeAdvance(
  row: ScheduledTask,
  now: Date,
): { lastRunAt: Date; nextRunAt: Date; disable?: boolean } {
  // One-off: never advance, just disable. `next_run_at` stays at the
  // fired timestamp (audit-friendly — we can see when it actually ran).
  if (row.kind === "one_off") {
    return { lastRunAt: row.nextRunAt, nextRunAt: row.nextRunAt, disable: true };
  }
  // Recurring: cron is non-null (DB CHECK enforces). Compute next
  // occurrence based on catchup policy.
  if (!row.cron) {
    // Should be unreachable given the CHECK, but defend against future
    // shape drift by throwing loudly instead of silently advancing to
    // `row.nextRunAt`.
    throw new Error(
      `scheduled_task ${row.id}: kind='recurring' but cron is null — CHECK constraint should have rejected this row`,
    );
  }
  const anchor = row.catchupMissed ? row.nextRunAt : now;
  const nextRunAt = computeNextRun(row.cron, row.timezone, anchor);
  return { lastRunAt: row.nextRunAt, nextRunAt };
}
