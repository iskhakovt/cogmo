/**
 * Scheduled-task ticker. A one-minute Temporal Schedule runs
 * `scheduledTaskTickerWorkflow` (`ticker.workflow.ts`), whose one activity
 * runs two transactions (design/scheduling.md → Fires):
 *
 *   1. The advance. Locks every enabled, due `scheduled_tasks` row via
 *      `FOR UPDATE SKIP LOCKED` (a one-off that has fired is never due), and
 *      for each writes the fire of its slot, `next_run_at`, as a keyed
 *      `scheduled_task_fires` insert, advances the row, and owes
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
 * The advance, per row:
 *   - A one-off fires its slot and is disabled.
 *   - A recurring row fires its slot and moves to the first occurrence after
 *     `now`, or, with `catchup_missed`, after the slot, so a backlog drains
 *     one slot a tick. With no occurrence after `now` it moves to the next
 *     after the slot, so each remaining slot fires a tick at a time, and
 *     with none after the slot it is disabled, its cursor left at the slot.
 *   - A recurring row whose cron or timezone does not parse fires nothing
 *     and is disabled, logged at error after the commit; the rest advance.
 */

import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { buildScheduledTaskFireEvent } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import { defineFunction } from "../../temporal/flow/define.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { AgentStore, ScheduledTask } from "../store/index.js";
import { nextOccurrence } from "./cron.js";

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
    | "advanceScheduledTask"
    | "disableScheduledTask"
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
  | { kind: "fire"; slot: Date; nextRunAt: Date; disable: boolean }
  | { kind: "unparseable"; message: string };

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
          match(await advanceWithFire(tx, deps, row.id, fire))
            .with("inserted", () =>
              owed.push(
                buildScheduledTaskFireEvent({
                  taskId: row.id,
                  scheduledFor: fire.slot.toISOString(),
                }),
              ),
            )
            .with("recovered", () => undefined)
            .exhaustive();
        })
        .with({ kind: "unparseable" }, async ({ message }) => {
          await deps.store.disableScheduledTask(tx, row.id);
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
 * arm: the insert arm alone owes the fire's event, so a retried advance owes
 * nothing twice.
 */
async function advanceWithFire(
  tx: Transaction,
  deps: SchedulingTickerDeps,
  taskId: string,
  fire: Extract<RowPlan, { kind: "fire" }>,
): Promise<"inserted" | "recovered"> {
  const written = await deps.store.insertOrRecoverFire(tx, {
    taskId,
    scheduledFor: fire.slot,
    missedSlots: 0,
    expiresAt: null,
  });
  await deps.store.advanceScheduledTask(tx, taskId, {
    lastRunAt: fire.slot,
    nextRunAt: fire.nextRunAt,
    disable: fire.disable,
  });
  return written.kind;
}

function planRow(row: ScheduledTask, now: Date): RowPlan {
  const slot = row.nextRunAt;
  // One-off: fire and disable; `next_run_at` stays at the slot.
  if (row.kind === "one_off") return { kind: "fire", slot, nextRunAt: slot, disable: true };
  if (row.cron === null) {
    // Unreachable given chk_scheduled_tasks_cron; throwing beats advancing
    // `next_run_at` to itself. An empty cron passes the CHECK and is
    // unparseable below.
    throw new Error(
      `scheduled_task ${row.id}: kind='recurring' but cron is null — CHECK constraint should have rejected this row`,
    );
  }
  const cron = row.cron;
  const after = (anchor: Date) => nextOccurrence(cron, row.timezone, anchor);
  const anchored = after(row.catchupMissed ? slot : now);
  if (anchored.isErr()) return { kind: "unparseable", message: anchored.error.message };
  if (anchored.value !== null) {
    return { kind: "fire", slot, nextRunAt: anchored.value, disable: false };
  }
  // Nothing after the anchor: drain the remaining slots one a tick, then stop.
  const following = row.catchupMissed ? anchored : after(slot);
  if (following.isErr()) return { kind: "unparseable", message: following.error.message };
  return following.value === null
    ? { kind: "fire", slot, nextRunAt: slot, disable: true }
    : { kind: "fire", slot, nextRunAt: following.value, disable: false };
}
