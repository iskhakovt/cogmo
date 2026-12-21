/**
 * `coding-task-run-failed`'s run (design/coding-delegation.md → The lane's
 * report): one per report of a coding run, reconciled against the row. A
 * failure other than `coding_run_failed` is a producer's breach, logged, and
 * the report is reconciled with no phase. A reconcile that exhausts its
 * attempts is logged and fails the run; the task stays where it was.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { ReconcileVerdict } from "./reconcile-coding-run.js";
import { CodingRunFailureSchema, CodingRunReportSchema } from "./run-exit.js";
import type { CodingTaskActivities } from "./task-activities.js";

const { reconcileCodingRun } = proxyActivities<CodingTaskActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 4 },
});

export async function codingRunFailedWorkflow(
  event: FlowEventOf<"flow/function.failed">,
): Promise<ReconcileVerdict> {
  // `where` admits only a coding run's report, whose trigger carries the task id.
  const report = CodingRunReportSchema.parse(event.data);
  const ids = { functionId: report.functionId, jobId: report.jobId };
  const failure = CodingRunFailureSchema.safeParse(report.failure);
  if (report.failure !== null && !failure.success) {
    log.error("coding run reported a failure the schema refuses", ids);
  }
  const { taskId, fixPass, approvedAt } = report.event.data;
  try {
    return await reconcileCodingRun({
      ...ids,
      childRunId: report.childRunId ?? null,
      reason: report.reason,
      phase: failure.success ? failure.data.details[0].phase : null,
      taskId,
      ...(fixPass !== undefined && { fixPass }),
      ...(approvedAt !== undefined && { approvedAt }),
    });
  } catch (error) {
    log.error("coding run failure unrecorded", { ...ids, taskId });
    throw error;
  }
}
