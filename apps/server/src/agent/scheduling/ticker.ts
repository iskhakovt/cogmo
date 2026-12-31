/**
 * Scheduled-task ticker. A one-minute Temporal Schedule runs
 * `scheduledTaskTickerWorkflow` (`ticker.workflow.ts`), whose one activity
 * runs two transactions (design/scheduling.md → Fires):
 *
 *   1. The advance. Locks every enabled, due task's `schedules` row via
 *      `FOR UPDATE SKIP LOCKED` (a one-off that has fired is never due), and
 *      for each writes the fire of its slot, `next_run_at`, as a keyed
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

import { Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildScheduledTaskFireEvent } from "../../temporal/events.js";
import { defineFunction } from "../../temporal/flow/define.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import {
  type AgentStore,
  type InsertedFire,
  type Lateness,
  MAX_MISSED_SLOTS,
  type ScheduledTask,
} from "../store/index.js";
import { countRuns, latestRun, nextOccurrence } from "./cron.js";
import { tellUnreadableSchedule } from "./unreadable-schedule.js";

/**
 * Hard cap on rows picked per tick. Personal-scale single-user usage is
 * dozens-not-hundreds, so 100 is generous; the cap bounds the transaction
 * and the owed events it records.
 */
const TICK_BATCH_SIZE = 100;

/** The shortest `next_occurrence` deadline, from the tick's `now`. */
const DEADLINE_FLOOR_MS = 5 * 60_000;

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

/** What the advance does with one due row. */
type RowPlan =
  | {
      kind: "fire";
      slot: Date;
      missedSlots: number;
      expiresAt: Date | null;
      nextRunAt: Date;
      disable: boolean;
    }
  | { kind: "unparseable"; cron: string; message: string };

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
      const plan = planRow(row, now);
      await match(plan)
        .with({ kind: "fire" }, async (fire) => {
          match(await advanceWithFire(tx, deps, row.scheduleId, fire, now))
            .with({ kind: "inserted", fire: { status: "owed" } }, () =>
              owed.push(
                buildScheduledTaskFireEvent({
                  taskId: row.id,
                  scheduledFor: fire.slot.toISOString(),
                }),
              ),
            )
            // Born expired: no event. Recovered: its insert arm owed it.
            .with(
              { kind: "inserted", fire: { status: P.union("dispatched", "skipped") } },
              () => undefined,
            )
            .with({ kind: "recovered" }, () => undefined)
            .exhaustive();
        })
        .with({ kind: "unparseable" }, async ({ cron, message }) => {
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
        })
        .exhaustive();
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

/**
 * Write the slot's fire and advance the row, returning the keyed insert's
 * arm and row: the insert arm alone owes the fire's event, so a retried
 * advance owes nothing twice, and only for a fire born `owed`.
 */
async function advanceWithFire(
  tx: Transaction,
  deps: SchedulingTickerDeps,
  scheduleId: string,
  fire: Extract<RowPlan, { kind: "fire" }>,
  now: Date,
): Promise<InsertedFire> {
  const expired = fire.expiresAt !== null && fire.expiresAt.getTime() <= now.getTime();
  const written = await deps.store.insertOrRecoverFire(tx, {
    scheduleId,
    scheduledFor: fire.slot,
    missedSlots: fire.missedSlots,
    expiresAt: fire.expiresAt,
    initial: expired ? { status: "expired", resolvedAt: now } : { status: "owed" },
  });
  await deps.store.advanceSchedule(tx, scheduleId, {
    lastRunAt: fire.slot,
    nextRunAt: fire.nextRunAt,
    disable: fire.disable,
  });
  return written;
}

function planRow(row: ScheduledTask, now: Date): RowPlan {
  // One-off: fire and disable; `next_run_at` stays at the slot.
  if (row.kind === "one_off") {
    const slot = row.nextRunAt;
    return {
      kind: "fire",
      slot,
      missedSlots: 0,
      expiresAt: deadline(row.lateness, { slot, next: null, now }),
      nextRunAt: slot,
      disable: true,
    };
  }
  if (row.cron === null) {
    // Unreachable given chk_scheduled_tasks_cron; throwing beats advancing
    // `next_run_at` to itself. An empty cron passes the CHECK and is
    // unparseable below.
    throw new Error(
      `scheduled_task ${row.id}: kind='recurring' but cron is null — CHECK constraint should have rejected this row`,
    );
  }
  const cron = row.cron;
  const plan = Result.combine([
    latestRun(cron, row.timezone, now),
    nextOccurrence(cron, row.timezone, now),
  ]).andThen(([latest, next]) => {
    // `next_run_at` is an occurrence at or before `now`, so the latest is never below it.
    const slot =
      latest !== null && latest.getTime() > row.nextRunAt.getTime() ? latest : row.nextRunAt;
    return countRuns(cron, row.timezone, {
      from: row.nextRunAt,
      before: slot,
      cap: MAX_MISSED_SLOTS,
    }).map(
      (missedSlots): RowPlan => ({
        kind: "fire",
        slot,
        missedSlots,
        // The slot is the latest occurrence at or before `now`, so the next after it is `next`.
        expiresAt: deadline(row.lateness, { slot, next, now }),
        // With no occurrence after `now`, the slot is the last: disable at it.
        nextRunAt: next ?? slot,
        disable: next === null,
      }),
    );
  });
  return plan.match(
    (fire) => fire,
    (error): RowPlan => ({ kind: "unparseable", cron, message: error.message }),
  );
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
