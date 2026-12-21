import { ExecError, type ExecFailure } from "../../sandbox/index.js";

/**
 * The outcome of a coding exec whose caller aborted it: the CLI session, the
 * verify suite, the commit and push, or the pre-submit's dry run. What the
 * exec did before the abort stands (a push may have landed); the caller reads
 * its own signal to tell why it aborted (design/coding-delegation.md →
 * Orchestration on Temporal → Activities).
 */
export interface Aborted {
  kind: "aborted";
}

export const ABORTED: Readonly<Aborted> = Object.freeze({ kind: "aborted" });

/**
 * An `aborted` outcome in a step that passes its exec no signal: no abort
 * can reach it, so one is a bug.
 */
export function abortedWithoutSignal(step: string): never {
  throw new Error(`${step}: the exec reports aborted, but the step passes it no signal`);
}

/**
 * Whether an exec's settlement is the disposal `signal` caused: `disposed`,
 * with the signal aborted. Every other settlement keeps its own outcome,
 * however late the signal aborts.
 */
export function disposedBy(signal: AbortSignal | undefined, failure: ExecFailure): boolean {
  return failure.kind === "disposed" && signal?.aborted === true;
}

/**
 * Whether an exec's start threw the disposal `signal` caused. An exec that
 * settles before its command runs rejects its start with `ExecError`, the
 * sandbox's one carrier of a lifecycle failure (`execFailureError`), so the
 * failure is read off the error.
 */
export function startDisposedBy(signal: AbortSignal | undefined, thrown: unknown): boolean {
  return thrown instanceof ExecError && disposedBy(signal, thrown.failure);
}

/**
 * Whether a rejection is `signal`'s own abort: its reason, or the
 * `AbortError` carrying it as `cause` that a spawned process fails with.
 */
export function rejectedBy(signal: AbortSignal | undefined, thrown: unknown): boolean {
  if (signal?.aborted !== true) return false;
  if (thrown === signal.reason) return true;
  return thrown instanceof Error && thrown.name === "AbortError" && thrown.cause === signal.reason;
}
