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
 * keeps its rows for the next run. Two sweeps may overlap (a timed-out
 * attempt beside its retry): a turn whose rows the other deleted after this
 * one read its page is passed over.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import type { SweepableTurn, SweepCutoffs, TurnRetentionStore } from "../../store/index.js";
import { type SweepTurnObjectsDeps, sweepTurnObjects } from "./sweep-turn-objects.js";

export interface SweepTerminalTurnsDeps extends SweepTurnObjectsDeps {
  runInTx: Transactor;
  turnRetentionStore: Pick<
    TurnRetentionStore,
    "listSweepableTurns" | "readSettledToolCalls" | "sweepTerminalTurns"
  >;
  now: () => Date;
  /** A number in [0, 1), which orders a page's turns for the bucket. */
  random: () => number;
}

/** Counts of what the path deleted, and of the turns it kept for their objects. */
export interface TerminalPathSweep {
  turns: number;
  deliveries: number;
  objects: number;
  /** Turns kept because a read, a listing or a delete failed or ran out of time. */
  objectTurnsFailed: number;
  /** Turns kept because `objectsDeadline` passed first. */
  objectTurnsWaiting: number;
}

/**
 * Pages of `batchSize` turns, at most `maxBatches`, until one comes back
 * short or `signal` aborts. A page's turns that may hold objects go to the
 * bucket in random order, so the same slow ones don't spend every run's time.
 * One turn's objects get at most `turnObjectsMs`, then count as failed; past
 * `objectsDeadline`, checked before each turn, the path sweeps only turns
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
    const [holders, others] = R.partition(page, (turn) => turn.mayHoldObjects);
    const turnIds = others.map((turn) => turn.turnId);
    for (const { turnId } of shuffled(holders, deps.random)) {
      if (signal.aborted) return total;
      if (deps.now().getTime() >= args.objectsDeadline.getTime()) {
        total.objectTurnsWaiting += 1;
        continue;
      }
      const swept = await sweepTurnObjects(deps, {
        turnId,
        createdBefore,
        toolRowsBefore,
        signal,
        timeoutMs: args.turnObjectsMs,
      });
      match(swept)
        .with({ kind: "swept" }, ({ deleted }) => {
          total.objects += deleted;
          turnIds.push(turnId);
        })
        .with({ kind: "failed" }, ({ deleted }) => {
          total.objects += deleted;
          total.objectTurnsFailed += 1;
        })
        .with({ kind: "aborted" }, ({ deleted }) => {
          total.objects += deleted;
        })
        .with({ kind: "gone" }, () => {})
        .exhaustive();
    }
    if (signal.aborted) return total;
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

/** `items` in an order `random` draws, each order as likely. */
function shuffled<T>(items: ReadonlyArray<T>, random: () => number): T[] {
  return R.pipe(
    items,
    R.map((item) => ({ item, key: random() })),
    R.sortBy(({ key }) => key),
    R.map(({ item }) => item),
  );
}
