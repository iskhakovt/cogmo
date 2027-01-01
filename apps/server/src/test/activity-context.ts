import { asyncLocalStorage, type Context } from "@temporalio/activity";

/** Run an activity as the worker does, as activity `activityId` of one workflow run. */
export function inActivity<T>(activityId: string, run: () => Promise<T>): Promise<T> {
  const info = { workflowExecution: { workflowId: "workflow", runId: "run" }, activityId };
  // A context with what `activityKey` reads; the SDK's own needs a worker.
  return asyncLocalStorage.run({ info } as unknown as Context, run);
}
