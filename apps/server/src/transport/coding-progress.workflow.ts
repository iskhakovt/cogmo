/** `coding-progress`'s run: one follow per task, through each session's channel. */

import { proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { CodingProgressActivities, CodingProgressFollow } from "./coding-progress.js";

const { followCodingTask } = proxyActivities<CodingProgressActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
});

export async function codingProgressWorkflow(
  event: FlowEventOf<"coding/task/start">,
): Promise<CodingProgressFollow[]> {
  return followCodingTask({ taskId: event.data.taskId });
}
