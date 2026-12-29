/**
 * Skill cron ticker. A one-minute Temporal Schedule runs
 * `skillCronTickerWorkflow` (`cron-ticker.workflow.ts`), whose one activity:
 *
 *   1. Locks every non-disabled `skills` row whose `schedule IS NOT NULL`
 *      and `next_run_at <= now()` via `FOR UPDATE SKIP LOCKED`, so a tick
 *      that overlaps another transaction doesn't double-pick a row.
 *   2. For each row: stamps `last_fired_at` to the row's stale fire time
 *      and advances `next_run_at` to the first occurrence after `now()` in
 *      the configured timezone.
 *   3. Records one `skills/cron.fire` per advanced row as an owed event, id
 *      `${skillId}:${scheduledFor}` from the row, in the same transaction
 *      (design/owed-events.md), and wakes the relay after the commit.
 *
 * An advanced row is no longer due and no later tick re-locks it, so the
 * owed event is what delivers its fire: the relay publishes it whatever
 * happens to the activity after the commit, and a retry finds the row
 * advanced and records nothing.
 *
 * Skills don't have a `lateness` policy — a row whose `next_run_at`
 * is multiple days in the past fires once with that stale timestamp and
 * the row's `next_run_at` then skips forward to the first occurrence after
 * `now()`. Operators can observe the latency via `last_fired_at` if needed;
 * the fire-handler doesn't surface lateness to any user-facing channel.
 *
 * A row is planned alone, so one schedule never holds up another:
 *   - One croner can't read, or whose date never comes, fires nothing and keeps its `next_run_at`, so it
 *     fires at the first tick that can read it. A one-off scheduled task tells
 *     the owner, once per registered version (design/scheduling.md →
 *     Unreadable schedules).
 *   - One with no occurrence after `now()` fires its last one and keeps it as
 *     `next_run_at`. With that one fired, it is passed over.
 *
 * Parallel to `src/agent/scheduling/ticker.ts` which serves the
 * `scheduled_tasks` table. Shared design: same FOR UPDATE SKIP LOCKED
 * pattern, same per-event id shape, same owed fires. Separate tables and
 * events because the dispatch semantics differ (skills are host-scoped,
 * `runner.invoke` instead of synthetic-inbound rotation). See
 * design/skills.md → Invocation.
 */

import { Result } from "neverthrow";
import { match } from "ts-pattern";
import { latestRun, nextOccurrence } from "../agent/scheduling/cron.js";
import { tellUnreadableSchedule } from "../agent/scheduling/unreadable-schedule.js";
import type { AgentStore } from "../agent/store/index.js";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { buildSkillCronFireEvent, type SkillCronFireData } from "../temporal/events.js";
import { defineFunction } from "../temporal/flow/define.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../temporal/store/index.js";
import type { SkillRow, SkillStore } from "./store/index.js";

/**
 * Hard cap on fires per tick; rows that can't fire are passed over on top of it.
 * Personal-scale single-user usage is dozens-not-hundreds; 100 bounds the
 * owed events the transaction records. Matches the `scheduled-task-ticker` cap by design — the two cron
 * systems share a load profile and we want one knob to tune.
 */
const TICK_BATCH_SIZE = 100;

export const skillCronTickerFunction = defineFunction({
  id: "skill-cron-ticker",
  workflowType: "skillCronTickerWorkflow",
  cron: { schedule: "* * * * *", paused: false },
});

export interface SkillCronTickerDeps {
  runInTx: Transactor;
  store: Pick<SkillStore, "lockDueScheduledSkills" | "advanceSkillSchedule">;
  agentStore: Pick<AgentStore, "getScheduledTaskByIdempotencyKey" | "createOrRecoverScheduledTask">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  /**
   * IANA timezone used to evaluate `manifest.schedule` cron expressions
   * when advancing `next_run_at`. Wired from `env.USER_TIMEZONE`.
   */
  userTimezone: string;
  /** Override for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
  /** Override for tests to inject a smaller batch size. */
  batchSize?: number;
}

export interface SkillCronTickerActivities {
  /** How many rows the tick advanced, each fire owed. */
  advanceDueSkillSchedules(): Promise<{ picked: number }>;
}

export function createSkillCronTickerActivities(
  deps: SkillCronTickerDeps,
): SkillCronTickerActivities {
  return { advanceDueSkillSchedules: () => advanceDueSkillSchedules(deps) };
}

/** What the advance does with one due row. */
type RowPlan =
  | { kind: "fire"; slot: Date; nextRunAt: Date }
  | { kind: "exhausted" }
  | { kind: "unparseable"; message: string };

/**
 * Lock the due rows, advance each, and owe their fires in lock order: one
 * transaction, so a failure leaves every row due and nothing owed.
 */
async function advanceDueSkillSchedules(deps: SkillCronTickerDeps): Promise<{ picked: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const batchSize = deps.batchSize ?? TICK_BATCH_SIZE;

  const { picked, refused, unreadable } = await deps.runInTx(async (tx) => {
    const fires: SkillCronFireData[] = [];
    const unreadable: Array<{ skillId: string; message: string }> = [];
    // Rows that can't fire stay due, so the pick goes past them until the batch is full.
    const passedOver: string[] = [];
    let due: readonly SkillRow[];
    do {
      due = await deps.store.lockDueScheduledSkills(tx, {
        now,
        limit: batchSize - fires.length,
        except: passedOver,
      });
      for (const row of due) {
        assertScheduledRow(row);
        await match(planRow(row, now, deps.userTimezone))
          .with({ kind: "fire" }, async ({ slot, nextRunAt }) => {
            fires.push(firePayload(row, slot));
            await deps.store.advanceSkillSchedule(tx, row.id, {
              lastFiredAt: slot,
              nextRunAt,
            });
          })
          .with({ kind: "exhausted" }, async () => {
            passedOver.push(row.id);
          })
          .with({ kind: "unparseable" }, async ({ message }) => {
            passedOver.push(row.id);
            const told = await tellUnreadableSchedule(
              deps.agentStore,
              tx,
              {
                subject: { kind: "skill", id: row.id, name: row.name, gitSha: row.gitSha },
                owner: { userId: row.runAsUserId, profileId: row.runAsProfileId },
                cron: row.schedule,
                timezone: deps.userTimezone,
                reason: message,
              },
              now,
            );
            if (told) {
              unreadable.push({ skillId: row.id, message });
            }
          })
          .exhaustive();
      }
    } while (due.length > 0 && fires.length < batchSize);
    const recorded =
      fires.length === 0
        ? []
        : await deps.owedEvents.record(tx, fires.map(buildSkillCronFireEvent));
    return { picked: fires.length, refused: refusedOf(recorded), unreadable };
  });

  for (const { skillId, message } of unreadable) {
    logger.error({ skillId, err: message }, "skill's schedule can't be used; it does not fire");
  }
  // An earlier record under a refused id waits for an operator; the advance stands.
  for (const { eventId, reason } of refused) {
    logger.warn({ eventId, reason }, "owed skill cron fire is refused");
  }
  if (picked > 0) void deps.relay.wake();
  return { picked };
}

/** A locked row, with what its CHECKs guarantee a live schedule holds. */
type ScheduledSkillRow = SkillRow & {
  schedule: string;
  nextRunAt: Date;
  runAsUserId: string;
  runAsProfileId: string;
};

/**
 * Narrow a locked row down to the type the downstream helpers expect.
 * The due pick's predicate and the `chk_skills_next_run_at_iff_schedule` and
 * `chk_skills_run_as_iff_live_schedule` CHECKs make a null in any of the four
 * unreachable for a row the ticker locked; this asserts the invariant once.
 */
function assertScheduledRow(row: SkillRow): asserts row is ScheduledSkillRow {
  if (
    row.schedule === null ||
    row.nextRunAt === null ||
    row.runAsUserId === null ||
    row.runAsProfileId === null
  ) {
    throw new Error(
      `skill ${row.id}: schedule, nextRunAt or run-as null on a locked row — invariant violated`,
    );
  }
}

function firePayload(row: SkillRow, slot: Date): SkillCronFireData {
  return {
    skillId: row.id,
    gitSha: row.gitSha,
    // The scheduled-for ts is the slot's, not now() — operators reading
    // skill_runs can see "this fire was 3 days late" by comparing
    // scheduledFor against the run's created_at.
    scheduledFor: slot.toISOString(),
  };
}

/**
 * Skip-ahead policy: advance to the first occurrence strictly after `now`.
 * One fire per outage window, no backfill.
 */
function planRow(row: ScheduledSkillRow, now: Date, userTimezone: string): RowPlan {
  return Result.combine([
    nextOccurrence(row.schedule, userTimezone, now),
    latestRun(row.schedule, userTimezone, now),
  ]).match(
    ([next, latest]): RowPlan => {
      if (next !== null) return { kind: "fire", slot: row.nextRunAt, nextRunAt: next };
      if (latest === null)
        return { kind: "unparseable", message: "it names a date that never comes" };
      // The last occurrence fires once and stays as the cursor, so a changed
      // timezone, which moves `latest`, doesn't fire it again.
      const fired = row.lastFiredAt?.getTime() ?? Number.NEGATIVE_INFINITY;
      return fired >= latest.getTime() || fired === row.nextRunAt.getTime()
        ? { kind: "exhausted" }
        : { kind: "fire", slot: latest, nextRunAt: latest };
    },
    ({ message }) => ({ kind: "unparseable", message }),
  );
}
