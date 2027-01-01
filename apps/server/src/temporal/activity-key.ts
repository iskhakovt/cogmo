import { Context } from "@temporalio/activity";

/**
 * The running activity's own key: the same for every attempt of it, and of no
 * other activity. The run is part of it, since a workflow continued as new
 * numbers its activities afresh.
 */
export function activityKey(): string {
  const { workflowExecution, activityId } = Context.current().info;
  const { workflowId, runId } = expectWorkflow(workflowExecution);
  return `${workflowId}:${runId}:${activityId}`;
}

/** Cogmo starts every activity from a workflow. */
function expectWorkflow<T>(execution: T | undefined): T {
  if (execution === undefined) throw new Error("an activity outside any workflow has no key");
  return execution;
}
