/**
 * How a step of an Observer fire reaches the fire's sequencing, the same on
 * the workflow and on `/reflect` (design/observation.md → Steps).
 */

/** A step that failed after its retries: which, and the name and message of what it threw. */
export interface StepFailure {
  step: string;
  name: string;
  message: string;
}

/** A step's value, or the failure it ended with after its retries. */
export type Settled<T> = { ok: true; value: T } | { ok: false; failure: StepFailure };

/** Where the sequencing logs: the workflow's `log`, or the process logger. */
export interface ObserverLog {
  debug(message: string, attrs: Record<string, unknown>): void;
  info(message: string, attrs: Record<string, unknown>): void;
  warn(message: string, attrs: Record<string, unknown>): void;
}
