/** `coding-announce-task-failure`'s run: one announcement per failed task. */

import { proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { FailureAnnouncement } from "./announce-task-failure.js";
import type { CodingLeafActivities } from "./leaf-activities.js";

const { announceTaskFailure } = proxyActivities<CodingLeafActivities>({
  startToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 5 },
});

export async function announceTaskFailureWorkflow(
  event: FlowEventOf<"coding/task/failed">,
): Promise<FailureAnnouncement> {
  return announceTaskFailure(event.data);
}
