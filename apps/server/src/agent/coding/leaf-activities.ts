/**
 * The activities of the coding leaf functions (`leaf-functions.ts`): each one
 * use case with its deps bound at boot. The use cases return what they did,
 * and anything they throw goes to the workflow's retry policy: a bug or a
 * transient failure.
 */

import { type AnnounceTaskFailureDeps, announceTaskFailure } from "./announce-task-failure.js";
import { type AutoRegisterSkillDeps, autoRegisterSkill } from "./auto-register-skill.js";

export interface CodingLeafActivityDeps {
  autoRegister: AutoRegisterSkillDeps;
  announce: AnnounceTaskFailureDeps;
}

export interface CodingLeafActivities {
  autoRegisterSkill: (
    args: Parameters<typeof autoRegisterSkill>[1],
  ) => ReturnType<typeof autoRegisterSkill>;
  announceTaskFailure: (
    failed: Parameters<typeof announceTaskFailure>[1],
  ) => ReturnType<typeof announceTaskFailure>;
}

export function createCodingLeafActivities(deps: CodingLeafActivityDeps): CodingLeafActivities {
  return {
    autoRegisterSkill: (args) => autoRegisterSkill(deps.autoRegister, args),
    announceTaskFailure: (failed) => announceTaskFailure(deps.announce, failed),
  };
}
