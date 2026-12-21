/**
 * The reconciler's delivery scan (design/turn-workflow.md → Stranded work and
 * the reconciler): each `owed` delivery row of a turn's reply, younger than
 * the namespace's retention, whose owner workflow the server reports closed
 * for longer than the grace. An owner it doesn't know is left: past
 * retention the row is the retention sweep's. The retention is read once per
 * scan.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import type { OwedDelivery, ReconcileScanArgs } from "../../handle-message/turn-activities.js";
import type { TurnReconcileStore } from "../../store/index.js";
import { closedPastGrace, type OwnerWorkflows, scanByOwner } from "./owner-workflows.js";

export interface ListOwedDeliveriesDeps {
  runInTx: Transactor;
  turnReconcileStore: Pick<TurnReconcileStore, "listOwedTurnDeliveries">;
  owners: OwnerWorkflows;
  now: () => Date;
}

/** Up to `limit` owed deliveries, oldest row first; the rest wait for the next run. */
export async function listOwedDeliveries(
  deps: ListOwedDeliveriesDeps,
  args: ReconcileScanArgs,
): Promise<{ deliveries: ReadonlyArray<OwedDelivery> }> {
  const now = deps.now();
  const createdAfter = new Date(now.getTime() - (await deps.owners.retentionMs()));
  const rows = await scanByOwner(
    {
      read: (page) =>
        deps.runInTx((tx) =>
          deps.turnReconcileStore.listOwedTurnDeliveries(tx, { ...page, createdAfter }),
        ),
      idOf: (row) => row.deliveryId,
      keep: async (row) => {
        const owner = await deps.owners.status(row.ownerWorkflowId);
        return match(owner)
          .with({ kind: "unknown" }, () => false)
          .with({ kind: "running" }, () => false)
          .with({ kind: "closed" }, ({ closedAt }) => closedPastGrace(closedAt, now))
          .exhaustive();
      },
    },
    args.limit,
  );
  return {
    deliveries: rows.map(({ deliveryId, conversationId, turnId }) => ({
      deliveryId,
      conversationId,
      turnId,
    })),
  };
}
