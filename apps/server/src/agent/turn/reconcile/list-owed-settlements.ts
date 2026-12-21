/**
 * The reconciler's settlement scan (design/turn-workflow.md → Stranded work
 * and the reconciler): each terminal turn still owing its settlement wake, in
 * a conversation that holds no turn, whose workflow the server reports closed
 * for longer than the grace, or doesn't know once the row is older than the
 * grace. A copy of a wake still in flight is Consume's no-op. A running owner
 * is still in its exit, and its lane holds the wake behind it.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import type { OwedSettlement, ReconcileScanArgs } from "../../handle-message/turn-activities.js";
import type { TurnReconcileStore } from "../../store/index.js";
import {
  closedPastGrace,
  type OwnerWorkflows,
  olderThanGrace,
  scanByOwner,
} from "./owner-workflows.js";

export interface ListOwedSettlementsDeps {
  runInTx: Transactor;
  turnReconcileStore: Pick<TurnReconcileStore, "listOwedSettlementTurns">;
  owners: Pick<OwnerWorkflows, "status">;
  now: () => Date;
}

/** Up to `limit` owed settlements, oldest turn first; the rest wait for the next run. */
export async function listOwedSettlements(
  deps: ListOwedSettlementsDeps,
  args: ReconcileScanArgs,
): Promise<{ settlements: ReadonlyArray<OwedSettlement> }> {
  const now = deps.now();
  const rows = await scanByOwner(
    {
      read: (page) =>
        deps.runInTx((tx) => deps.turnReconcileStore.listOwedSettlementTurns(tx, page)),
      idOf: (row) => row.turnId,
      keep: async (row) => {
        const owner = await deps.owners.status(row.executionKey);
        return match(owner)
          .with({ kind: "unknown" }, () => olderThanGrace(row.createdAt, now))
          .with({ kind: "running" }, () => false)
          .with({ kind: "closed" }, ({ closedAt }) => closedPastGrace(closedAt, now))
          .exhaustive();
      },
    },
    args.limit,
  );
  return {
    settlements: rows.map(({ turnId, conversationId }) => ({ turnId, conversationId })),
  };
}
