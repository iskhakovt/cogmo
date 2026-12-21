/**
 * A turn's execution key (design/turn-workflow.md → Units), the durable id
 * every write of the turn is keyed on and its stream key. On Temporal it is
 * the turn workflow's id, which is its lane job id, `handle-message:<turn/wake
 * id>` as the dispatcher forms it (`runId`, `temporal/flow/dispatcher.ts`):
 * the workflow reads it from `workflowInfo().workflowId`, the lane report
 * from the report's `jobId`. An Inngest `handle-message` run's key is
 * {@link turnExecutionKey}.
 */

/** An Inngest `handle-message` run's key: its run id, stable across the run's retries and carried by both failure reporters. */
export function turnExecutionKey(runId: string): string {
  return `inngest:${runId}`;
}
