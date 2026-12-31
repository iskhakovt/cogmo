/**
 * The claim of a skill's fire (design/scheduling.md → Skills on this
 * scheduler), in the transaction that inserts its run under the fire's key:
 * a fire is `dispatched` iff its key has a row, a run's or a skip's
 * tombstone. {@link claimSkillFire} is for a run about to start, and
 * {@link skipKeyedFire} writes the tombstone.
 */

import { match } from "ts-pattern";
import { assertTransitioned, tooLate } from "../agent/scheduling/owed-fire.js";
import type { AgentStore, ScheduleFire, ScheduleFireSkipReason } from "../agent/store/index.js";
import type { Transaction } from "../db/index.js";
import type {
  ScheduledSkill,
  SkillRunIdentity,
  SkillStore,
  SkipKeyedRun,
  SkipKeyedRunParams,
} from "./store/index.js";

export interface ClaimSkillFireDeps {
  store: Pick<SkillStore, "lockSkillSchedule" | "getRunByIdempotencyKey" | "skipKeyedRun">;
  agentStore: Pick<
    AgentStore,
    "findFire" | "insertOrRecoverFire" | "setLastDispatchedFor" | "claimFire" | "skipFire"
  >;
  clock: () => Date;
}

/** One slot of one skill, as its event names it. */
export interface SkillSlot {
  skillId: string;
  scheduledFor: Date;
  /** The slot's `schedule_fires` row; absent on an event owed before fires had rows. */
  fireId?: string | undefined;
}

/** What the run was prepared from, checked again under the lock. */
export interface PreparedVersion {
  gitSha: string;
  runAs: SkillRunIdentity;
}

/** Why no run starts for a fire. */
export type FireRefusal =
  /** The fire is skipped, by this claim or before it. */
  | { kind: "skipped"; reason: ScheduleFireSkipReason }
  /** The fire's row went with its schedule, or was pruned. */
  | { kind: "fire_gone" }
  /** The skill was deployed, disabled or unscheduled since the run was prepared. */
  | { kind: "skill_changed" };

export type FireClaim = { kind: "claimed" } | FireRefusal;

/**
 * Lock the skill and its schedule and resolve the slot's fire: `skipped` when
 * it is too late, `dispatched` otherwise. The caller found no run under the
 * fire's key in this transaction. A concurrent claim that commits first raised
 * `last_dispatched_for`, so the lock raises `40001` and the retry finds its run.
 */
export async function claimSkillFire(
  tx: Transaction,
  deps: ClaimSkillFireDeps,
  { skillId, scheduledFor, fireId }: SkillSlot,
  prepared: PreparedVersion,
): Promise<FireClaim> {
  const scheduled = await deps.store.lockSkillSchedule(tx, skillId);
  if (scheduled === undefined) return { kind: "skill_changed" };
  const { skill, schedule } = scheduled;
  if (
    skill.gitSha !== prepared.gitSha ||
    skill.runAsUserId !== prepared.runAs.userId ||
    skill.runAsProfileId !== prepared.runAs.profileId
  ) {
    return { kind: "skill_changed" };
  }
  if (fireId === undefined) {
    const { fire } = await deps.agentStore.insertOrRecoverFire(tx, {
      scheduleId: schedule.id,
      scheduledFor,
      missedSlots: 0,
      expiresAt: null,
      initial: { status: "owed" },
    });
    return resolveFire(tx, deps, schedule, fire);
  }
  const fire = await deps.agentStore.findFire(tx, schedule.id, scheduledFor);
  return fire?.id === fireId ? resolveFire(tx, deps, schedule, fire) : { kind: "fire_gone" };
}

/** Resolve a fire whose key has no row, under the lock on its schedule. */
async function resolveFire(
  tx: Transaction,
  deps: ClaimSkillFireDeps,
  schedule: ScheduledSkill["schedule"],
  fire: ScheduleFire,
): Promise<{ kind: "claimed" } | { kind: "skipped"; reason: ScheduleFireSkipReason }> {
  return match(fire)
    .returnType<ReturnType<typeof resolveFire>>()
    .with({ status: "skipped" }, async ({ skipReason }) => ({
      kind: "skipped",
      reason: skipReason,
    }))
    .with({ status: "dispatched" }, async ({ id }) => {
      // The claim and the key's row commit in one transaction, and no run is deleted.
      throw new Error(`fire ${id}: dispatched with no run`);
    })
    .with({ status: "owed" }, async (owed) => {
      const now = deps.clock();
      const reason = tooLate(owed, schedule.lastDispatchedFor, now);
      if (reason !== null) {
        const skipped = await deps.agentStore.skipFire(tx, owed.id, { reason, resolvedAt: now });
        assertTransitioned(skipped, owed.id);
        return { kind: "skipped", reason };
      }
      await deps.agentStore.setLastDispatchedFor(tx, schedule.id, owed.scheduledFor);
      assertTransitioned(await deps.agentStore.claimFire(tx, owed.id, now), owed.id);
      return { kind: "claimed" };
    })
    .exhaustive();
}

/** {@link SkipKeyedRun}, or why no row is written. */
export type SkippedFire =
  | SkipKeyedRun
  /** The fire is skipped for its own reason, which stands. */
  | { kind: "already_skipped"; reason: ScheduleFireSkipReason }
  /** The event's fire is gone and another has its slot, so the key is that one's. */
  | { kind: "replaced" };

/**
 * Write a skip's tombstone under the fire's key and resolve the fire with it,
 * or skip the fire alone when it is too late. It takes the claim's locks in
 * the claim's order, so the two never deadlock.
 */
export async function skipKeyedFire(
  tx: Transaction,
  deps: ClaimSkillFireDeps,
  { skillId, scheduledFor, fireId }: SkillSlot,
  tombstone: SkipKeyedRunParams,
): Promise<SkippedFire> {
  const scheduled = await deps.store.lockSkillSchedule(tx, skillId);
  const fire =
    scheduled === undefined
      ? undefined
      : await deps.agentStore.findFire(tx, scheduled.schedule.id, scheduledFor);
  if (scheduled !== undefined && fire !== undefined) {
    const held = await deps.store.getRunByIdempotencyKey(tx, tombstone.idempotencyKey);
    if (held === undefined) {
      if (fireId !== undefined && fire.id !== fireId) return { kind: "replaced" };
      const resolved = await resolveFire(tx, deps, scheduled.schedule, fire);
      if (resolved.kind === "skipped") {
        return { kind: "already_skipped", reason: resolved.reason };
      }
    }
  }
  return deps.store.skipKeyedRun(tx, tombstone);
}
