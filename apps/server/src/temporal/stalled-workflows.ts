/**
 * The read behind the `workflows:stalled` liveness entry (design/liveness.md →
 * Stalled workflows): the namespace's running workflows whose workflow tasks
 * keep failing, from the visibility store.
 */

import type { StalledWorkflows } from "../liveness/stalled-workflows-check.js";

type Nullish<T> = T | null | undefined;

/** What the read needs of the Temporal connection. */
export interface VisibilityConnection {
  withDeadline<R>(deadline: number, fn: () => Promise<R>): Promise<R>;
  workflowService: {
    describeNamespace(request: { namespace: string }): Promise<{
      namespaceInfo?: Nullish<{
        capabilities?: Nullish<{ reportedProblemsSearchAttribute?: Nullish<boolean> }>;
      }>;
    }>;
    countWorkflowExecutions(request: {
      namespace: string;
      query: string;
    }): Promise<{ count: { toNumber(): number } }>;
    listWorkflowExecutions(request: {
      namespace: string;
      query: string;
      pageSize: number;
    }): Promise<{
      executions: ReadonlyArray<{
        execution?: Nullish<{ workflowId?: Nullish<string> }>;
        type?: Nullish<{ name?: Nullish<string> }>;
      }>;
    }>;
  };
}

/**
 * The server sets `TemporalReportedProblems` after a run of consecutive
 * workflow-task failures or timeouts and removes it when a task completes. A
 * workflow closed while it is set keeps it, hence the status. The categories
 * are named so that another kind of problem doesn't count.
 */
const STALLED_QUERY =
  'ExecutionStatus = "Running" AND TemporalReportedProblems IN ("category=WorkflowTaskFailed", "category=WorkflowTaskTimedOut")';

/** How many of the stalled workflows a read names. */
const SAMPLE_SIZE = 3;

/**
 * Read the stalled workflows. The requests share a deadline `deadlineMs` from
 * the call; the SDK's own retries of a refused connection can end a few seconds
 * past it. A failed request rejects, except the one for the names: a confirmed
 * stall is reported without them. `unsupported` when the namespace doesn't
 * report the attribute: with its threshold set to 0 a count succeeds with 0.
 */
export async function readStalledWorkflows(
  { connection, namespace }: { connection: VisibilityConnection; namespace: string },
  deadlineMs: number,
): Promise<StalledWorkflows> {
  const { workflowService } = connection;
  return connection.withDeadline(Date.now() + deadlineMs, async () => {
    const { namespaceInfo } = await workflowService.describeNamespace({ namespace });
    if (namespaceInfo?.capabilities?.reportedProblemsSearchAttribute !== true) {
      return { kind: "unsupported" };
    }
    const counted = await workflowService.countWorkflowExecutions({
      namespace,
      query: STALLED_QUERY,
    });
    const count = counted.count.toNumber();
    if (count === 0) return { kind: "reported", count, sample: [] };
    const sample = await workflowService
      .listWorkflowExecutions({ namespace, query: STALLED_QUERY, pageSize: SAMPLE_SIZE })
      .then(
        ({ executions }) =>
          executions.map(({ execution, type }) => ({
            workflowId: execution?.workflowId ?? "unknown",
            workflowType: type?.name ?? "unknown",
          })),
        () => null,
      );
    return { kind: "reported", count, sample };
  });
}
