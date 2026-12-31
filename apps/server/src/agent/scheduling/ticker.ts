/**
 * Scheduled-task ticker. A one-minute Temporal Schedule runs
 * `scheduledTaskTickerWorkflow` (`ticker.workflow.ts`), whose one activity
 * runs two transactions (design/scheduling.md → Fires):
 *
 *   1. The advance. Locks every enabled, due task's `schedules` row via
 *      `FOR UPDATE SKIP LOCKED` (a one-off that has fired is never due), and
 *      for each writes the fire of its slot (`advance-schedule.ts`) as a keyed
 *      `schedule_fires` insert, advances the row, and owes
 *      `agent/scheduled-task.fire` (id `${taskId}:${scheduledFor}`) on the
 *      insert arm alone (design/owed-events.md). It wakes the relay after
 *      the commit.
 *   2. The sweep. Skips `expired` the `owed` fires past their deadline, and
 *      prunes fires resolved more than 30 days ago.
 *
 * An advance that commits keeps its fires whatever happens to the activity
 * afterwards: the relay publishes them. The activity has one attempt, and
 * the next tick finds the rows advanced and owes nothing.
 *
 * The advance, per row (design/scheduling.md → Fires → Lateness):
 *   - A one-off fires its slot, `next_run_at`, and is disabled.
 *   - A recurring row fires the latest occurrence in `[next_run_at, now]`,
 *     counting the earlier ones as its `missed_slots`, and moves to the
 *     first occurrence after `now`. With none, it is disabled, its cursor
 *     left at the slot.
 *   - The fire's `expires_at` follows the task's `lateness`. A slot already
 *     past it is written `skipped: expired` and owes nothing.
 *   - A recurring row whose cron or timezone does not parse fires nothing
 *     and is disabled, logged at error after the commit; the rest advance.
 *     A one-off task written with the disable tells its owner
 *     (`unreadable-schedule.ts`).
 */

import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildScheduledTaskFireEvent } from "../../temporal/events.js";
import { defineFunction } from "../../temporal/flow/define.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { AgentStore } from "../store/index.js";
import { advanceWithFire, planFire } from "./advance-schedule.js";
import { tellUnreadableSchedule } from "./unreadable-schedule.js";

/**
 * Hard cap on rows picked per tick. Personal-scale single-user usage is
 * dozens-not-hundreds, so 100 is generous; the cap bounds the transaction
 * and the owed events it records.
 */
const TICK_BATCH_SIZE = 100;

/** Owed fires one sweep expires at most. */
const SWEEP_EXPIRE_LIMIT = 100;
/** Resolved fires one sweep prunes at most. */
const SWEEP_PRUNE_LIMIT = 1_000;
/** How long a resolved fire is kept; `last_dispatched_for` outlives it. */
const FIRE_RETENTION_MS = 30 * 24 * 60 * 60_000;

export const scheduledTaskTickerFunction = defineFunction({
  id: "scheduled-task-ticker",
  workflowType: "scheduledTaskTickerWorkflow",
  cron: { schedule: "* * * * *", paused: false },
});

export interface SchedulingTickerDeps {
  runInTx: Transactor;
  store: Pick<
    AgentStore,
    | "lockDueScheduledTasks"
    | "advanceSchedule"
    | "disableScheduledTask"
    | "getScheduledTaskByIdempotencyKey"
    | "createOrRecoverScheduledTask"
    | "insertOrRecoverFire"
    | "expireOwedFires"
    | "pruneResolvedFires"
  >;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  /** Override for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
  /** Override for tests to inject a smaller batch size. */
  batchSize?: number;
}

export interface SchedulingTickerActivities {
  /** How many due rows the tick locked: each advanced with its fire, or disabled. */
  advanceDueScheduledTasks(): Promise<{ picked: number }>;
}

export function createSchedulingTickerActivities(
  deps: SchedulingTickerDeps,
): SchedulingTickerActivities {
  return { advanceDueScheduledTasks: () => advanceDueScheduledTasks(deps) };
}

/**
 * Lock the due rows, write and owe their fires and advance them: one
 * transaction, so a failure leaves every row due and nothing owed. Then sweep
 * the fires in a second.
 */
async function advanceDueScheduledTasks(deps: SchedulingTickerDeps): Promise<{ picked: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const batchSize = deps.batchSize ?? TICK_BATCH_SIZE;

  const { picked, refused, unparseable } = await deps.runInTx(async (tx) => {
    const due = await deps.store.lockDueScheduledTasks(tx, { now, limit: batchSize });
    const owed: ReturnType<typeof buildScheduledTaskFireEvent>[] = [];
    const unparseable: Array<{ taskId: string; message: string }> = [];
    for (const row of due) {
      const plan = planFire(row, now);
      if (plan.isOk()) {
        if (await advanceWithFire(tx, deps.store, row.scheduleId, plan.value, now)) {
          owed.push(
            buildScheduledTaskFireEvent({
              taskId: row.id,
              scheduledFor: plan.value.slot.toISOString(),
            }),
          );
        }
        continue;
      }
      const { cron, message } = plan.error;
      await deps.store.disableScheduledTask(tx, row.id);
      await tellUnreadableSchedule(
        deps.store,
        tx,
        {
          subject: { kind: "task", id: row.id, prompt: row.prompt, slot: row.nextRunAt },
          owner: { userId: row.userId, profileId: row.profileId },
          cron,
          timezone: row.timezone,
          reason: message,
        },
        now,
      );
      unparseable.push({ taskId: row.id, message });
    }
    const recorded = owed.length === 0 ? [] : await deps.owedEvents.record(tx, owed);
    return { picked: due.length, refused: refusedOf(recorded), unparseable };
  });

  for (const { taskId, message } of unparseable) {
    logger.error({ taskId, err: message }, "scheduled task's schedule does not parse; disabled");
  }
  // An earlier record under a refused id waits for an operator; the advance stands.
  for (const { eventId, reason } of refused) {
    logger.warn({ eventId, reason }, "owed scheduled-task fire is refused");
  }
  if (picked > 0) void deps.relay.wake();

  await deps.runInTx(async (tx) => {
    await deps.store.expireOwedFires(tx, { now, limit: SWEEP_EXPIRE_LIMIT });
    await deps.store.pruneResolvedFires(tx, {
      resolvedBefore: new Date(now.getTime() - FIRE_RETENTION_MS),
      limit: SWEEP_PRUNE_LIMIT,
    });
  });
  return { picked };
}
