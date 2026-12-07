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
 *   3. Records one `skills/cron.fire` per row as an owed event, id
 *      `${skillId}:${scheduledFor}` from the row, in the same transaction
 *      (design/owed-events.md), and wakes the relay after the commit.
 *
 * An advanced row is no longer due and no later tick re-locks it, so the
 * owed event is what delivers its fire: the relay publishes it whatever
 * happens to the activity after the commit, and a retry finds the row
 * advanced and records nothing.
 *
 * Skills don't have a `catchup_missed` policy — a row whose `next_run_at`
 * is multiple days in the past fires once with that stale timestamp and
 * the row's `next_run_at` then skips forward to the first occurrence after
 * `now()`. Operators can observe the latency via `last_fired_at` if needed;
 * the fire-handler doesn't surface lateness to any user-facing channel.
 *
 * Parallel to `src/agent/scheduling/ticker.ts` which serves the
 * `scheduled_tasks` table. Shared design: same FOR UPDATE SKIP LOCKED
 * pattern, same per-event id shape, same owed fires. Separate tables and
 * events because the dispatch semantics differ (skills are host-scoped,
 * `runner.invoke` instead of synthetic-inbound rotation). See
 * design/skills.md → Invocation.
 */

import { match } from "ts-pattern";
import { computeNextRun } from "../agent/scheduling/cron.js";
import type { Transactor } from "../db/index.js";
import { buildSkillCronFireEvent, type SkillCronFireData } from "../inngest/events.js";
import { logger } from "../logger.js";
import { defineFunction } from "../temporal/flow/define.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import type { SkillRow, SkillStore } from "./store/index.js";

/**
 * Hard cap on rows picked per tick. Personal-scale single-user usage is
 * dozens-not-hundreds; 100 bounds the transaction and the owed events it
 * records. Matches the `scheduled-task-ticker` cap by design — the two cron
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

/**
 * Lock the due rows, advance each, and owe their fires in lock order: one
 * transaction, so a failure leaves every row due and nothing owed.
 */
async function advanceDueSkillSchedules(deps: SkillCronTickerDeps): Promise<{ picked: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const batchSize = deps.batchSize ?? TICK_BATCH_SIZE;

  const picked = await deps.runInTx(async (tx) => {
    const due = await deps.store.lockDueScheduledSkills(tx, { now, limit: batchSize });
    if (due.length === 0) return 0;
    const fires: SkillCronFireData[] = [];
    for (const row of due) {
      assertScheduledRow(row);
      fires.push(firePayload(row));
      await deps.store.advanceSkillSchedule(
        tx,
        row.id,
        computeAdvance(row, now, deps.userTimezone),
      );
    }
    const recorded = await deps.owedEvents.record(
      tx,
      fires.map((fire) => buildSkillCronFireEvent(fire)),
    );
    for (const outcome of recorded) {
      match(outcome)
        .with({ kind: "owed" }, () => undefined)
        // An earlier record under this id waits for an operator; the advance stands.
        .with({ kind: "refused" }, ({ eventId, reason }) =>
          logger.warn({ eventId, reason }, "owed skill cron fire is refused"),
        )
        .exhaustive();
    }
    return due.length;
  });

  if (picked > 0) void deps.relay.wake();
  return { picked };
}

/**
 * Narrow a locked row down to the type the downstream helpers expect.
 * The partial index + `chk_skills_next_run_at_iff_schedule` CHECK make
 * `schedule = null` and `nextRunAt = null` unreachable for a row the
 * ticker locked — this guard catches future shape drift that bypasses
 * either guarantee and asserts the invariant once instead of relitigating
 * it inside every helper.
 */
function assertScheduledRow(
  row: SkillRow,
): asserts row is SkillRow & { schedule: string; nextRunAt: Date } {
  if (row.schedule === null || row.nextRunAt === null) {
    throw new Error(
      `skill ${row.id}: schedule/nextRunAt null on a locked row — invariant violated`,
    );
  }
}

function firePayload(row: SkillRow & { nextRunAt: Date }): SkillCronFireData {
  return {
    skillId: row.id,
    skillName: row.name,
    gitSha: row.gitSha,
    // The scheduled-for ts is the row's ORIGINAL fire time, not now() —
    // operators reading skill_runs can see "this fire was 3 days late" by
    // comparing scheduledFor against the run's created_at.
    scheduledFor: row.nextRunAt.toISOString(),
  };
}

function computeAdvance(
  row: SkillRow & { schedule: string; nextRunAt: Date },
  now: Date,
  userTimezone: string,
): { lastFiredAt: Date; nextRunAt: Date } {
  // Skip-ahead policy: advance to the first occurrence strictly after
  // now(). One fire per outage window, no backfill.
  const nextRunAt = computeNextRun(row.schedule, userTimezone, now);
  return { lastFiredAt: row.nextRunAt, nextRunAt };
}
