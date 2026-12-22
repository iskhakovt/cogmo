/**
 * The reconciler's delivery scan (design/turn-workflow.md → Stranded work and
 * the reconciler): each `owed` delivery row of a turn's reply, younger than
 * the namespace's retention, whose owner workflow the server reports closed
 * for longer than the grace. An owner it doesn't know was lost with its
 * Temporal when the row predates the current handover
 * (design/temporal-rebuild.md → What else recovers), and the reply is owed; a
 * later row's is left. The retention and the handover are read once per scan.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import type { OwedDelivery, ReconcileScanArgs } from "../../handle-message/turn-activities.js";
import type { CutoverStore, TurnReconcileStore } from "../../store/index.js";
import { closedPastGrace, type OwnerWorkflows, scanByOwner } from "./owner-workflows.js";

export interface ListOwedDeliveriesDeps {
  runInTx: Transactor;
  turnReconcileStore: Pick<TurnReconcileStore, "listOwedTurnDeliveries">;
  cutoverStore: Pick<CutoverStore, "findCurrentCutover">;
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
  const handover = await deps.runInTx((tx) => deps.cutoverStore.findCurrentCutover(tx));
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
          .with(
            { kind: "unknown" },
            () => handover !== undefined && row.createdAt < handover.createdAt,
          )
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
