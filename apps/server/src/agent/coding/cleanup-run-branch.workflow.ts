/**
 * `coding-cleanup-run-branch`'s run (design/coding-delegation.md → Failed-run
 * branch retention): `coding/task/pr-opened` deletes `cogmo/run/<task-id>`.
 */

import { proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { RunBranchCleanup } from "./cleanup-run-branch.js";
import type { CodingLeafActivities } from "./leaf-activities.js";

const { deleteRunBranch } = proxyActivities<CodingLeafActivities>({
  startToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 5 },
});

export async function cleanupRunBranchWorkflow(
  event: FlowEventOf<"coding/task/pr-opened">,
): Promise<RunBranchCleanup> {
  return deleteRunBranch({ taskId: event.data.taskId });
}
