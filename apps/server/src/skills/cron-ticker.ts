/**
 * Skill cron ticker. A one-minute Temporal Schedule runs
 * `skillCronTickerWorkflow` (`cron-ticker.workflow.ts`), which:
 *
 *   1. Locks every non-disabled `skills` row whose `schedule IS NOT NULL`
 *      and `next_run_at <= now()` via `FOR UPDATE SKIP LOCKED`, so a tick
 *      that overlaps another transaction doesn't double-pick a row.
 *   2. For each row: stamps `last_fired_at` to the row's stale fire time
 *      and advances `next_run_at` to the first occurrence after `now()` in
 *      the configured timezone, all inside the same transaction, returning
 *      the per-row fire payloads as the activity's result.
 *   3. Emits `skills/cron.fire` per payload through the `emit` activity. Each
 *      event carries `id = ${skillId}:${scheduledFor}`, from the row, so a
 *      retried emit lands once on either engine.
 *
 * The advance commits before the emit, so an advanced row is no longer due
 * and no later tick re-locks it: the run's own emit is what delivers its
 * fire, and it retries until the event is accepted. One residual loses the
 * fire: the advance commits but Temporal never records the activity's result
 * (the worker dies first), so the retry finds the row not due.
 *
 * Skills don't have a `catchup_missed` policy — a row whose `next_run_at`
 * is multiple days in the past fires once with that stale timestamp and
 * the row's `next_run_at` then skips forward to the first occurrence after
 * `now()`. Operators can observe the latency via `last_fired_at` if needed;
 * the fire-handler doesn't surface lateness to any user-facing channel.
 *
 * Parallel to `src/agent/scheduling/ticker.ts` which serves the
 * `scheduled_tasks` table. Shared design: same FOR UPDATE SKIP LOCKED
 * pattern, same per-event id shape. Separate tables and events because the
 * dispatch semantics differ (skills are host-scoped, `runner.invoke` instead
 * of synthetic-inbound rotation). See design/skills.md → Invocation.
 */

import { computeNextRun } from "../agent/scheduling/cron.js";
import type { Transactor } from "../db/index.js";
import { defineFunction } from "../temporal/flow/define.js";
import type { SkillRow, SkillStore } from "./store/index.js";

/**
 * Hard cap on rows picked per tick. Personal-scale single-user usage is
 * dozens-not-hundreds; 100 bounds the activity's result and the emitted
 * batch, both recorded in history. Matches the `scheduled-task-ticker` cap
 * by design — the two cron systems share a load profile and we want one
 * knob to tune.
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

/** Payload mirror of `skillCronFire.data`. */
export interface SkillFirePayload {
  skillId: string;
  skillName: string;
  gitSha: string;
  scheduledFor: string;
}

export interface SkillCronTickerActivities {
  advanceDueSkillSchedules(): Promise<SkillFirePayload[]>;
}

export function createSkillCronTickerActivities(
  deps: SkillCronTickerDeps,
): SkillCronTickerActivities {
  return { advanceDueSkillSchedules: () => advanceDueSkillSchedules(deps) };
}

/**
 * Lock the due rows, advance each, and return the fire payloads in the order
 * they were locked: one transaction, so a failure leaves every row due.
 */
async function advanceDueSkillSchedules(deps: SkillCronTickerDeps): Promise<SkillFirePayload[]> {
  const now = (deps.now ?? (() => new Date()))();
  const batchSize = deps.batchSize ?? TICK_BATCH_SIZE;

  return deps.runInTx(async (tx) => {
    const due = await deps.store.lockDueScheduledSkills(tx, { now, limit: batchSize });
    const events: SkillFirePayload[] = [];
    for (const row of due) {
      assertScheduledRow(row);
      events.push(buildFirePayload(row));
      await deps.store.advanceSkillSchedule(
        tx,
        row.id,
        computeAdvance(row, now, deps.userTimezone),
      );
    }
    return events;
  });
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

function buildFirePayload(row: SkillRow & { nextRunAt: Date }): SkillFirePayload {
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
