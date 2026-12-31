/**
 * The claim of a skill's fire (design/scheduling.md → Skills on this
 * scheduler), in the transaction that inserts its run under the fire's key:
 * a fire is `dispatched` iff its key has a row, a run's or a skip's
 * tombstone. {@link claimSkillFire} is for a run about to start, and
 * {@link skipKeyedFire} writes the tombstone.
 */

import { match } from "ts-pattern";
import { assertTransitioned, tooLate } from "../agent/scheduling/owed-fire.js";
import type { AgentStore, ScheduleFireSkipReason } from "../agent/store/index.js";
import type { Transaction } from "../db/index.js";
import type {
  SkillRunIdentity,
  SkillStore,
  SkipKeyedRun,
  SkipKeyedRunParams,
} from "./store/index.js";

export interface ClaimSkillFireDeps {
  store: Pick<SkillStore, "lockSkillSchedule" | "getSkillById" | "skipKeyedRun">;
  agentStore: Pick<
    AgentStore,
    "findFire" | "insertOrRecoverFire" | "setLastDispatchedFor" | "claimFire" | "skipFire"
  >;
  clock: () => Date;
}

/** One slot of one skill. */
export interface SkillSlot {
  skillId: string;
  scheduledFor: Date;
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
  /** The skill was deployed, disabled or unscheduled since the run was prepared. */
  | { kind: "skill_changed" };

export type FireClaim = { kind: "claimed" } | FireRefusal;

/**
 * Lock the skill's schedule and resolve the slot's fire: `skipped` when it is
 * too late, `dispatched` otherwise. The caller found no run under the fire's
 * key in this transaction. A concurrent claim that commits first raised
 * `last_dispatched_for`, so the lock raises `40001` and the retry finds its run.
 */
export async function claimSkillFire(
  tx: Transaction,
  deps: ClaimSkillFireDeps,
  { skillId, scheduledFor }: SkillSlot,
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
  // An event whose fire has no row, from a tick that wrote none or of a
  // schedule dropped since, gets one here, with no deadline.
  const { fire } = await deps.agentStore.insertOrRecoverFire(tx, {
    scheduleId: schedule.id,
    scheduledFor,
    missedSlots: 0,
    expiresAt: null,
    initial: { status: "owed" },
  });
  return match(fire)
    .returnType<Promise<FireClaim>>()
    .with({ status: "skipped" }, async ({ skipReason }) => ({
      kind: "skipped",
      reason: skipReason,
    }))
    .with({ status: "dispatched" }, async ({ id }) => {
      // The claim and the run commit in one transaction, and no run is deleted.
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

/** {@link SkipKeyedRun}, or a fire that was skipped before: its reason stands, and no row is written. */
export type SkippedFire =
  SkipKeyedRun | { kind: "already_skipped"; reason: ScheduleFireSkipReason };

/**
 * Write a skip's tombstone under the fire's key and resolve the fire with it.
 * It needs no lock: a concurrent claim, sweep or discard of the fire that
 * commits first raises `40001` on the write, and the retry reads it.
 */
export async function skipKeyedFire(
  tx: Transaction,
  deps: ClaimSkillFireDeps,
  { skillId, scheduledFor }: SkillSlot,
  tombstone: SkipKeyedRunParams,
): Promise<SkippedFire> {
  const skill = await deps.store.getSkillById(tx, skillId);
  const scheduleId = skill?.scheduleId ?? null;
  const fire =
    scheduleId === null ? undefined : await deps.agentStore.findFire(tx, scheduleId, scheduledFor);
  if (fire?.status === "skipped") return { kind: "already_skipped", reason: fire.skipReason };
  const written = await deps.store.skipKeyedRun(tx, tombstone);
  if (written.kind === "inserted" && fire?.status === "owed") {
    assertTransitioned(await deps.agentStore.claimFire(tx, fire.id, tombstone.finishedAt), fire.id);
  }
  return written;
}
