/**
 * Ids of events a workflow emits by hand. Free of imports, so a workflow
 * bundles it without the event schemas and their SDK.
 */

/** The id of a cursor's `pipeline/stage.due`: one stage execution per (run, stage, iteration). */
export function pipelineStageDueId(
  runId: string,
  cursor: { stageIndex: number; iteration: number },
): string {
  return `pipeline-stage-due-${runId}-${cursor.stageIndex}-${cursor.iteration}`;
}
