/**
 * What the reconciler asks the Temporal server about a row's owner
 * (design/turn-workflow.md → Stranded work and the reconciler), behind a port
 * the use cases take by injection, and the scan they share: a store read
 * paged by id, each row weighed against its owner.
 */

import { type Client, WorkflowNotFoundError } from "@temporalio/client";

/**
 * An owner workflow as the server reports it. `closed` carries its close
 * time; `unknown`: the server has no execution with the id, because retention
 * deleted it or it never ran on this namespace.
 */
export type OwnerStatus =
  { kind: "running" } | { kind: "closed"; closedAt: Date } | { kind: "unknown" };

export interface OwnerWorkflows {
  /**
   * The latest run of the workflow with this id; past `deadline` the call
   * fails with gRPC's `DEADLINE_EXCEEDED` from the server or `CANCELLED` from
   * the client's timer, whichever comes first.
   */
  status(workflowId: string, deadline?: Date): Promise<OwnerStatus>;
  /** The namespace's workflow-execution retention, in milliseconds. */
  retentionMs(): Promise<number>;
}

/**
 * How long an owner stays closed, or a row unclaimed by an unknown owner,
 * before the reconciler acts: longer than the lane report's retry window.
 */
export const RECONCILE_GRACE_MS = 15 * 60_000;

/** Whether an owner that closed at `closedAt` closed longer ago than the grace. */
export function closedPastGrace(closedAt: Date, now: Date): boolean {
  return now.getTime() - closedAt.getTime() > RECONCILE_GRACE_MS;
}

/** Whether a row is older than the grace. */
export function olderThanGrace(createdAt: Date, now: Date): boolean {
  return now.getTime() - createdAt.getTime() > RECONCILE_GRACE_MS;
}

/**
 * Up to `limit` rows `keep` accepts, read in pages of `limit` past each
 * page's last id until that many are kept or the rows run out. Rows past the
 * last one kept wait for the next run. Each page is its own read, so no
 * server call runs inside a transaction.
 */
export async function scanByOwner<R>(
  scan: {
    read: (page: { afterId: string | null; limit: number }) => Promise<ReadonlyArray<R>>;
    idOf: (row: R) => string;
    keep: (row: R) => Promise<boolean>;
  },
  limit: number,
): Promise<R[]> {
  const kept: R[] = [];
  let afterId: string | null = null;
  for (;;) {
    const page = await scan.read({ afterId, limit });
    for (const row of page) {
      if (await scan.keep(row)) kept.push(row);
      if (kept.length >= limit) return kept;
    }
    const last = page.at(-1);
    if (last === undefined || page.length < limit) return kept;
    afterId = scan.idOf(last);
  }
}

/**
 * The port over a Temporal client: `describe()` of the id's latest run, a
 * `WorkflowNotFoundError` read as `unknown`, under the client's
 * `withDeadline` when the caller passes a deadline: the worker's
 * `NativeConnection` sends a deadline as the request's timeout and ignores an
 * abort signal; the retention from
 * `describeNamespace`.
 */
export function temporalOwnerWorkflows(temporal: {
  client: Client;
  namespace: string;
}): OwnerWorkflows {
  return {
    async status(workflowId, deadline) {
      const describe = () => temporal.client.workflow.getHandle(workflowId).describe();
      const described = await (deadline === undefined
        ? describe()
        : temporal.client.withDeadline(deadline, describe)
      ).catch((error: unknown) => {
        if (error instanceof WorkflowNotFoundError) return null;
        throw error;
      });
      if (described === null) return { kind: "unknown" };
      if (described.status.name === "RUNNING") return { kind: "running" };
      // The server sets the close time of every execution that is not running.
      if (described.closeTime === undefined) {
        throw new Error(`owner ${workflowId}: ${described.status.name} with no close time`);
      }
      return { kind: "closed", closedAt: described.closeTime };
    },
    async retentionMs() {
      const described = await temporal.client.workflowService.describeNamespace({
        namespace: temporal.namespace,
      });
      const ttl = described.config?.workflowExecutionRetentionTtl;
      // Every namespace has a retention: registering one requires it.
      if (ttl === null || ttl === undefined) {
        throw new Error(`namespace ${temporal.namespace}: no retention`);
      }
      const seconds =
        typeof ttl.seconds === "number" ? ttl.seconds : (ttl.seconds?.toNumber() ?? 0);
      return seconds * 1000 + Math.floor((ttl.nanos ?? 0) / 1e6);
    },
  };
}
