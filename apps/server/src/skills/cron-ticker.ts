/**
 * Skill cron ticker. A one-minute Temporal Schedule runs
 * `skillCronTickerWorkflow` (`cron-ticker.workflow.ts`), whose one activity:
 *
 *   1. Locks every due schedule of a skill that is not disabled, and the
 *      skill, via `FOR NO KEY UPDATE SKIP LOCKED`, so a tick that overlaps
 *      another transaction doesn't double-pick a row.
 *   2. For each, as the scheduled tasks' ticker does (`planFire`,
 *      `advanceWithFire`): writes the fire of its latest slot at or before
 *      `now`, with the earlier ones it stands for as `missed_slots` and the
 *      next one as its deadline, and advances the schedule.
 *   3. Owes one `skills/cron.fire` per fire written, id
 *      `${skillId}:${scheduledFor}`, in the same transaction
 *      (design/owed-events.md), and wakes the relay after the commit.
 *
 * An advanced row is no longer due, so the owed event is what delivers its
 * fire: the relay publishes it whatever happens to the activity after the
 * commit, and a retry finds the row advanced and records nothing. The
 * scheduled tasks' ticker sweeps the fires of both.
 *
 * A row is planned alone, so one schedule never holds up another. One croner
 * can't read, or whose date never comes, fires nothing and keeps its
 * `next_run_at`, so it fires at the first tick that can read it. A one-off
 * scheduled task tells the owner, once per registered version
 * (design/scheduling.md → Unreadable schedules).
 *
 * A tick of its own beside `src/agent/scheduling/ticker.ts`, so neither
 * kind's failure holds up the other's slots.
 */

import { err, ok, type Result } from "neverthrow";
import {
  advanceWithFire,
  type PlannedFire,
  planFire,
  type UnreadableCron,
} from "../agent/scheduling/advance-schedule.js";
import { latestRun } from "../agent/scheduling/cron.js";
import { tellUnreadableSchedule } from "../agent/scheduling/unreadable-schedule.js";
import type { AgentStore } from "../agent/store/index.js";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { buildSkillCronFireEvent } from "../temporal/events.js";
import { defineFunction } from "../temporal/flow/define.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../temporal/store/index.js";
import type { ScheduledSkill, SkillRow, SkillRunIdentity, SkillStore } from "./store/index.js";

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
  store: Pick<SkillStore, "lockDueScheduledSkills">;
  agentStore: Pick<
    AgentStore,
    | "insertOrRecoverFire"
    | "advanceSchedule"
    | "getScheduledTaskByIdempotencyKey"
    | "createOrRecoverScheduledTask"
  >;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  /**
   * IANA timezone used to evaluate `manifest.schedule` cron expressions
   * when advancing a schedule. Wired from `env.USER_TIMEZONE`.
   */
  userTimezone: string;
  /** Override for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
  /** Override for tests to inject a smaller batch size. */
  batchSize?: number;
}

export interface SkillCronTickerActivities {
  /** How many rows the tick advanced, each with its fire. */
  advanceDueSkillSchedules(): Promise<{ picked: number }>;
}

export function createSkillCronTickerActivities(
  deps: SkillCronTickerDeps,
): SkillCronTickerActivities {
  return { advanceDueSkillSchedules: () => advanceDueSkillSchedules(deps) };
}

/**
 * Lock the due rows, write and owe their fires in lock order and advance
 * them: one transaction, so a failure leaves every row due and nothing owed.
 */
async function advanceDueSkillSchedules(deps: SkillCronTickerDeps): Promise<{ picked: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const batchSize = deps.batchSize ?? TICK_BATCH_SIZE;

  const { picked, refused, unreadable } = await deps.runInTx(async (tx) => {
    const owed: ReturnType<typeof buildSkillCronFireEvent>[] = [];
    const unreadable: Array<{ skillId: string; message: string }> = [];
    // Rows that can't fire stay due, so the pick goes past them until the batch is full.
    const passedOver: string[] = [];
    let picked = 0;
    let due: readonly ScheduledSkill[];
    do {
      due = await deps.store.lockDueScheduledSkills(tx, {
        now,
        limit: batchSize - picked,
        except: passedOver,
      });
      for (const row of due) {
        const { skill, schedule } = row;
        const plan = planSkillFire(row, deps.userTimezone, now);
        if (plan.isOk()) {
          // A final slot that fired before the upgrade to schedules left its schedule on.
          if (
            plan.value.disable &&
            schedule.lastRunAt?.getTime() === schedule.nextRunAt.getTime()
          ) {
            await deps.agentStore.advanceSchedule(tx, schedule.id, {
              lastRunAt: schedule.lastRunAt,
              nextRunAt: schedule.nextRunAt,
              disable: true,
            });
            continue;
          }
          picked += 1;
          const fire = await advanceWithFire(tx, deps.agentStore, schedule.id, plan.value, now);
          if (fire !== null) {
            // The slot, not now(): `skill_runs` shows how late the run is.
            const scheduledFor = plan.value.slot.toISOString();
            owed.push(
              buildSkillCronFireEvent({
                skillId: skill.id,
                gitSha: skill.gitSha,
                scheduledFor,
                fireId: fire.id,
              }),
            );
          }
          continue;
        }
        const { cron, message } = plan.error;
        passedOver.push(skill.id);
        const told = await tellUnreadableSchedule(
          deps.agentStore,
          tx,
          {
            subject: { kind: "skill", id: skill.id, name: skill.name, gitSha: skill.gitSha },
            owner: runAsOf(skill),
            cron,
            timezone: deps.userTimezone,
            reason: message,
          },
          now,
        );
        if (told) unreadable.push({ skillId: skill.id, message });
      }
    } while (due.length > 0 && picked < batchSize);
    const recorded = owed.length === 0 ? [] : await deps.owedEvents.record(tx, owed);
    return { picked, refused: refusedOf(recorded), unreadable };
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

/** The fire of a due skill; a schedule whose date never comes is one to correct. */
function planSkillFire(
  { schedule }: ScheduledSkill,
  timezone: string,
  now: Date,
): Result<PlannedFire, UnreadableCron> {
  const { cron, nextRunAt, lateness } = schedule;
  return planFire({ kind: "recurring", cron, timezone, nextRunAt, lateness }, now).andThen(
    (fire): Result<PlannedFire, UnreadableCron> => {
      const occurs = !fire.disable || latestRun(cron, timezone, now).unwrapOr(null) !== null;
      return occurs ? ok(fire) : err({ cron, message: "it names a date that never comes" });
    },
  );
}

/** Who an enabled, scheduled skill runs as; `chk_skills_run_as_iff_live_schedule` requires both. */
function runAsOf(skill: SkillRow): SkillRunIdentity {
  if (skill.runAsUserId === null || skill.runAsProfileId === null) {
    throw new Error(`skill ${skill.id}: scheduled and enabled, with no run-as identity`);
  }
  return { userId: skill.runAsUserId, profileId: skill.runAsProfileId };
}
