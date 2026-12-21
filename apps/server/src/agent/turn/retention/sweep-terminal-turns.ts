/**
 * The retention sweep's first path (design/turn-workflow.md → Retention):
 * the child rows of each terminal turn claimed before the cutoff or failed by
 * the reconciler, and its reply's delivery rows past `owed`. A row past
 * `owed` is never written again, so no owner is asked; a turn whose reply
 * still has an `owed` row waits for the age path to settle it. Each batch is
 * one transaction; a sweep that dies between two leaves rows the next finds.
 */

import type { Transactor } from "../../../db/index.js";
import type { TurnRetentionStore } from "../../store/index.js";

export interface SweepTerminalTurnsDeps {
  runInTx: Transactor;
  turnRetentionStore: Pick<TurnRetentionStore, "sweepTerminalTurns">;
}

/**
 * Batches of `batchSize` turns, at most `maxBatches`, until one comes back
 * short or `signal` aborts.
 */
export async function sweepTerminalTurns(
  deps: SweepTerminalTurnsDeps,
  args: { createdBefore: Date; batchSize: number; maxBatches: number; signal: AbortSignal },
): Promise<{ turns: number; deliveries: number }> {
  const total = { turns: 0, deliveries: 0 };
  for (let batch = 0; batch < args.maxBatches && !args.signal.aborted; batch++) {
    const swept = await deps.runInTx((tx) =>
      deps.turnRetentionStore.sweepTerminalTurns(tx, {
        createdBefore: args.createdBefore,
        limit: args.batchSize,
      }),
    );
    total.turns += swept.turns;
    total.deliveries += swept.deliveries;
    if (swept.turns < args.batchSize) break;
  }
  return total;
}
