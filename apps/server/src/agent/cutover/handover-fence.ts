/**
 * The fence of a handover's steps (design/temporal-rebuild.md → The steps).
 * The bootstrap lock dies with its connection, and another boot can then
 * finish the handover and serve, or a rebuild supersede it, while this one runs
 * on, so every write reads the handover's row first and stops this boot once it
 * has left `rearming`.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import type { CutoverStore } from "../store/index.js";
import type { CutoverStatusValue } from "../store/schema.js";

export interface HandoverFence {
  /**
   * Every step's transactor. Its transactions open by holding the row `FOR
   * SHARE`, so the move out of `rearming` waits for them, and one whose
   * snapshot predates that move raises `40001`, retries and stops.
   */
  runInTx: Transactor;
  /**
   * Read the row just before an effect no transaction covers. The row can
   * still move between the read and the effect.
   */
  check(): Promise<void>;
}

export interface HandoverFenceDeps {
  runInTx: Transactor;
  store: Pick<CutoverStore, "shareCutoverStatus">;
}

/**
 * Run `steps` behind the fence of the handover `handoverId`. An error is the
 * status its row moved to while they ran, and the transaction that found it
 * wrote nothing.
 */
export async function behindHandoverFence<T>(
  deps: HandoverFenceDeps,
  handoverId: string,
  steps: (fence: HandoverFence) => Promise<T>,
): Promise<Result<T, CutoverStatusValue>> {
  let moved: CutoverStatusValue | undefined;
  // Thrown through a transaction to roll it back; caught below alone.
  const stop = new Error("the handover left rearming");
  const hold = async (tx: Transaction): Promise<void> => {
    match(await deps.store.shareCutoverStatus(tx, handoverId))
      .with("rearming", () => undefined)
      .with("done", "superseded", (status) => {
        moved = status;
        throw stop;
      })
      .exhaustive();
  };
  const fence: HandoverFence = {
    runInTx: (cb) =>
      deps.runInTx(async (tx) => {
        await hold(tx);
        return cb(tx);
      }),
    check: () => deps.runInTx(hold),
  };
  try {
    return ok(await steps(fence));
  } catch (error) {
    if (error === stop && moved !== undefined) return err(moved);
    throw error;
  }
}

/** `dispatcher`, each call behind {@link HandoverFence.check}. */
export function fencedDispatcher(
  fence: Pick<HandoverFence, "check">,
  dispatcher: Pick<Dispatcher, "emit" | "startRun">,
): Pick<Dispatcher, "emit" | "startRun"> {
  return {
    emit: async (...args) => {
      await fence.check();
      return dispatcher.emit(...args);
    },
    startRun: async (...args) => {
      await fence.check();
      return dispatcher.startRun(...args);
    },
  };
}
