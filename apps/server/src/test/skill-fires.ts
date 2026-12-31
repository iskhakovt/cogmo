/** A scheduled skill with a fire, for the tests of what reads or resolves one. */

import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Transactor } from "../db/index.js";
import { DrizzleSkillStore, type SkillRunIdentity } from "../skills/store/index.js";
import { expectDefined } from "./assertions.js";

export const SKILL_SHA = "0123456789abcdef0123456789abcdef01234567";

/** A skill due daily at 09:00, `runAs` its identity. */
export function seedScheduledSkill(tx: Transactor, runAs: SkillRunIdentity) {
  return tx((trx) =>
    new DrizzleSkillStore().insertSkill(trx, {
      name: "morning-brief",
      tier: "wasm",
      riskTier: "auto",
      effects: [],
      schedule: "0 9 * * *",
      scheduleNextRunAt: new Date("2026-06-01T09:00:00Z"),
      scheduleRunAs: runAs,
      gitSha: SKILL_SHA,
      lockfileHash: null,
      inputs: { type: "object", properties: {} },
      outputs: null,
    }),
  );
}

/** An `owed` fire of the skill's schedule. */
export async function seedSkillFire(
  tx: Transactor,
  skill: { scheduleId: string | null },
  scheduledFor: Date,
  expiresAt: Date | null = null,
) {
  const { fire } = await tx((trx) =>
    new DrizzleAgentStore().insertOrRecoverFire(trx, {
      scheduleId: expectDefined(skill.scheduleId, "schedule"),
      scheduledFor,
      missedSlots: 0,
      expiresAt,
      initial: { status: "owed" },
    }),
  );
  return fire;
}
