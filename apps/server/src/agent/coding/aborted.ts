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
