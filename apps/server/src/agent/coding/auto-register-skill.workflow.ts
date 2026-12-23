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
  // The fetch, register's own deadline (`REGISTER_TIMEOUT_MS`, 300 s), and up
  // to a minute's wait on a rejection's post.
  startToCloseTimeout: "10 minutes",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

export async function autoRegisterSkillWorkflow(
  event: FlowEventOf<"coding/task/pr-opened">,
): Promise<AutoRegisterResult> {
  return autoRegisterSkill({ taskId: event.data.taskId });
}
