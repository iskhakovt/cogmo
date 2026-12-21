import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { TurnStatusValue } from "../store/schema.js";

/** Whether the turn still runs, so an iteration's use case may read on and write. */
export function turnRuns(status: TurnStatusValue): boolean {
  return match(status)
    .with("open", () => true)
    .with("completed", "failed", () => false)
    .exhaustive();
}

/**
 * One write of a cancellable attempt. The signal is checked inside every
 * execution of `write`, the transactor's re-runs on `40001` included, so a
 * cancelled attempt commits nothing and throws only the signal's reason.
 */
export function writeUnlessCancelled<T>(
  runInTx: Transactor,
  signal: AbortSignal,
  write: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return runInTx(async (tx) => {
    signal.throwIfAborted();
    return write(tx);
  });
}
