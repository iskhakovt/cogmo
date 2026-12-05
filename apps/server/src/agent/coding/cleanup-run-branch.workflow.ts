/**
 * The run-branch cleanup on a task's terminal event (design/coding-delegation.md
 * → Failed-run branch retention): `coding/task/pr-opened` deletes
 * `cogmo/run/<task-id>`, and `coding/task/failed` keeps it for the weekly
 * sweep. The decision is the trigger's, durable for the run.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { RunBranchCleanup } from "./cleanup-run-branch.js";
import type { CodingLeafActivities } from "./leaf-activities.js";

const { deleteRunBranch } = proxyActivities<CodingLeafActivities>({
  startToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 5 },
});

export async function cleanupRunBranchWorkflow(
  event: FlowEventOf<"coding/task/pr-opened"> | FlowEventOf<"coding/task/failed">,
): Promise<RunBranchCleanup> {
  return match(event)
    .with({ name: "coding/task/failed" }, async ({ data }): Promise<RunBranchCleanup> => {
      log.info("task failed: run branch kept for the sweep", { taskId: data.taskId });
      return { kind: "kept" };
    })
    .with({ name: "coding/task/pr-opened" }, ({ data }) => deleteRunBranch({ taskId: data.taskId }))
    .exhaustive();
}
