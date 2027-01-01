/** `coding-failure-notice`'s run: one post per failed task, through each session's channel. */

import { proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { CodingFailureNoticeActivities, CodingFailurePost } from "./coding-failure-notice.js";

const { postCodingFailureNotice } = proxyActivities<CodingFailureNoticeActivities>({
  startToCloseTimeout: "1m",
  // A retry never posts again; it settles what the attempt before it left.
  retry: { maximumAttempts: 5 },
});

export async function codingFailureNoticeWorkflow(
  event: FlowEventOf<"coding/task/failure-notice">,
): Promise<CodingFailurePost[]> {
  return postCodingFailureNotice(event.data);
}
