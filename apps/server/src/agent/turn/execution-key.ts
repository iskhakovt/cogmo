/**
 * A `handle-message` run's turn key (design/turn-batching.md → Units): its run
 * id, stable across the run's retries and carried by both failure reporters.
 */
export function turnExecutionKey(runId: string): string {
  return `inngest:${runId}`;
}
