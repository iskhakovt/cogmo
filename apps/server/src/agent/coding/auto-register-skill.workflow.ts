/**
 * `coding-auto-register-skill`'s run: one register attempt per task. The
 * register isn't idempotent under retry, so a failed attempt is final; the
 * user re-authors through chat.
 */

import { proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { AutoRegisterResult } from "./auto-register-skill.js";
import type { CodingLeafActivities } from "./leaf-activities.js";

const { autoRegisterSkill } = proxyActivities<CodingLeafActivities>({
  // Register's own deadline (`REGISTER_TIMEOUT_MS`, 300 s) plus the fetch before it.
  startToCloseTimeout: "10 minutes",
  retry: { maximumAttempts: 1 },
});

export async function autoRegisterSkillWorkflow(
  event: FlowEventOf<"coding/task/pr-opened">,
): Promise<AutoRegisterResult> {
  return autoRegisterSkill({ taskId: event.data.taskId });
}
