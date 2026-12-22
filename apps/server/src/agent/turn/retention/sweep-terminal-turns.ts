/**
 * The retention sweep's first path (design/turn-workflow.md → Retention):
 * the stray generated objects and the child rows of each terminal turn
 * claimed before the cutoff or failed by the reconciler, and its reply's
 * delivery rows past `owed`. A row past `owed` is never written again, so no
 * owner is asked; a turn whose reply still has an `owed` row waits for the
 * age path to settle it.
 *
 * A page's turns are read in one transaction, their objects deleted outside
 * any, and the rows of the turns whose objects are done deleted in another,
 * which reads the turns' conditions again. The rows say which objects to
 * keep, so they go last: a turn whose objects failed, or whose sweep died,
 * keeps its rows for the next run.
 */

import type { Transactor } from "../../../db/index.js";
import type { SweepableTurn, SweepCutoffs, TurnRetentionStore } from "../../store/index.js";
import { type SweepTurnObjectsDeps, sweepTurnObjects } from "./sweep-turn-objects.js";

export interface SweepTerminalTurnsDeps extends SweepTurnObjectsDeps {
  runInTx: Transactor;
  turnRetentionStore: Pick<
    TurnRetentionStore,
    "listSweepableTurns" | "listSettledToolCalls" | "sweepTerminalTurns"
  >;
  now: () => Date;
}

/** Counts of what the path deleted, and of the turns it kept for their objects. */
export interface TerminalPathSweep {
  turns: number;
  deliveries: number;
  objects: number;
  /** Turns kept because a listing or a delete failed. */
  objectTurnsFailed: number;
  /** Turns kept because `objectsDeadline` passed first. */
  objectTurnsWaiting: number;
}

/**
 * Pages of `batchSize` turns, at most `maxBatches`, until one comes back
 * short or `signal` aborts. One turn's objects get at most `turnObjectsMs`,
 * then count as failed; past `objectsDeadline` the path sweeps only turns
 * that hold none.
 */
export async function sweepTerminalTurns(
  deps: SweepTerminalTurnsDeps,
  args: SweepCutoffs & {
    batchSize: number;
    maxBatches: number;
    signal: AbortSignal;
    objectsDeadline: Date;
    turnObjectsMs: number;
  },
): Promise<TerminalPathSweep> {
  const { createdBefore, toolRowsBefore, signal } = args;
  const total: TerminalPathSweep = {
    turns: 0,
    deliveries: 0,
    objects: 0,
    objectTurnsFailed: 0,
    objectTurnsWaiting: 0,
  };
  let afterId: string | null = null;
  for (let batch = 0; batch < args.maxBatches && !signal.aborted; batch++) {
    const cursor: string | null = afterId;
    const page: ReadonlyArray<SweepableTurn> = await deps.runInTx((tx) =>
      deps.turnRetentionStore.listSweepableTurns(tx, {
        createdBefore,
        toolRowsBefore,
        afterId: cursor,
        limit: args.batchSize,
      }),
    );
    const turnIds: string[] = [];
    for (const { turnId, mayHoldObjects } of page) {
      if (signal.aborted) return total;
      if (!mayHoldObjects) {
        turnIds.push(turnId);
        continue;
      }
      const left = args.objectsDeadline.getTime() - deps.now().getTime();
      if (left <= 0) {
        total.objectTurnsWaiting += 1;
        continue;
      }
      const swept = await sweepTurnObjects(deps, {
        turnId,
        signal: AbortSignal.any([signal, AbortSignal.timeout(args.turnObjectsMs)]),
      });
      total.objects += swept.deleted;
      if (signal.aborted) return total;
      if (swept.done) turnIds.push(turnId);
      else total.objectTurnsFailed += 1;
    }
    const rows = await deps.runInTx(async (tx) =>
      signal.aborted
        ? { turns: 0, deliveries: 0 }
        : deps.turnRetentionStore.sweepTerminalTurns(tx, {
            createdBefore,
            toolRowsBefore,
            turnIds,
          }),
    );
    total.turns += rows.turns;
    total.deliveries += rows.deliveries;
    const last = page.at(-1);
    if (last === undefined || page.length < args.batchSize) break;
    afterId = last.turnId;
  }
  return total;
}
