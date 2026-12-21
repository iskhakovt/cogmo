/**
 * The reconciler's held-turn scan (design/turn-workflow.md → Stranded work
 * and the reconciler): each `open` turn whose workflow, its execution key,
 * the server reports closed for longer than the grace or doesn't know. A
 * running owner's turn is healthy however long it runs; one closed within
 * the grace is left to the lane report and the next run.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import type { ReconcileScanArgs, StrandedTurn } from "../../handle-message/turn-activities.js";
import type { TurnReconcileStore } from "../../store/index.js";
import { closedPastGrace, type OwnerWorkflows, scanByOwner } from "./owner-workflows.js";

export interface ListStrandedTurnsDeps {
  runInTx: Transactor;
  turnReconcileStore: Pick<TurnReconcileStore, "listHeldTurns">;
  owners: Pick<OwnerWorkflows, "status">;
  now: () => Date;
}

/** Up to `limit` stranded turns, oldest claim first; the rest wait for the next run. */
export async function listStrandedTurns(
  deps: ListStrandedTurnsDeps,
  args: ReconcileScanArgs,
): Promise<{ turns: ReadonlyArray<StrandedTurn> }> {
  const now = deps.now();
  const rows = await scanByOwner(
    {
      read: (page) => deps.runInTx((tx) => deps.turnReconcileStore.listHeldTurns(tx, page)),
      idOf: (row) => row.turnId,
      keep: async (row) => {
        const owner = await deps.owners.status(row.executionKey);
        return match(owner)
          .with({ kind: "unknown" }, () => true)
          .with({ kind: "running" }, () => false)
          .with({ kind: "closed" }, ({ closedAt }) => closedPastGrace(closedAt, now))
          .exhaustive();
      },
    },
    args.limit,
  );
  return {
    turns: rows.map(({ turnId, conversationId, executionKey }) => ({
      turnId,
      conversationId,
      executionKey,
    })),
  };
}
