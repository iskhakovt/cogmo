/**
 * The activities of the coding leaf functions (`leaf-functions.ts`): each one
 * use case with its deps bound at boot. The use cases return what they did,
 * and anything they throw goes to the workflow's retry policy: a bug, a
 * transient failure, or a GitHub status `deleteRunBranch` doesn't read as an
 * outcome (a 409 for a protected branch is retried to its attempts too).
 */

import { type AnnounceTaskFailureDeps, announceTaskFailure } from "./announce-task-failure.js";
import { type AutoRegisterSkillDeps, autoRegisterSkill } from "./auto-register-skill.js";
import { type CleanupRunBranchDeps, deleteRunBranch } from "./cleanup-run-branch.js";

export interface CodingLeafActivityDeps {
  autoRegister: AutoRegisterSkillDeps;
  cleanup: CleanupRunBranchDeps;
  announce: AnnounceTaskFailureDeps;
}

export interface CodingLeafActivities {
  autoRegisterSkill: (
    args: Parameters<typeof autoRegisterSkill>[1],
  ) => ReturnType<typeof autoRegisterSkill>;
  deleteRunBranch: (
    args: Parameters<typeof deleteRunBranch>[1],
  ) => ReturnType<typeof deleteRunBranch>;
  announceTaskFailure: (
    failed: Parameters<typeof announceTaskFailure>[1],
  ) => ReturnType<typeof announceTaskFailure>;
}

export function createCodingLeafActivities(deps: CodingLeafActivityDeps): CodingLeafActivities {
  return {
    autoRegisterSkill: (args) => autoRegisterSkill(deps.autoRegister, args),
    deleteRunBranch: (args) => deleteRunBranch(deps.cleanup, args),
    announceTaskFailure: (failed) => announceTaskFailure(deps.announce, failed),
  };
}
