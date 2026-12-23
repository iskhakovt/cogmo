import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { TurnStatusValue } from "../store/schema.js";

/**
 * Whether the turn still runs, so an iteration's use case may read on and
 * write. A paused turn is not runnable: only a late attempt of the
 * generation before the pause reads it.
 */
export function turnRuns(status: TurnStatusValue): boolean {
  return match(status)
    .with("open", () => true)
    .with("paused", "completed", "interrupted", "failed", () => false)
    .exhaustive();
}

/**
 * One write of a cancellable attempt. The signal is checked inside every
 * execution of `write`, the transactor's re-runs on `40001` included, both
 * before its work and after it, still inside the transaction: a cancellation
 * seen by either check throws the signal's reason and rolls the write back.
 * One that lands after the second check, while the commit is in flight,
 * commits, and the retry reads the row.
 */
export function writeUnlessCancelled<T>(
  runInTx: Transactor,
  signal: AbortSignal,
  write: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return runInTx(async (tx) => {
    signal.throwIfAborted();
    const written = await write(tx);
    signal.throwIfAborted();
    return written;
  });
}

/**
 * A use case's whole body under its cancellation: once the signal has fired,
 * whatever the body throws (a dependency's own error, a push's) is replaced
 * by the signal's reason, so a cancelled attempt throws nothing else.
 */
export async function cancellable<T>(signal: AbortSignal, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}
