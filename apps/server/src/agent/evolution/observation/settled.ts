/**
 * How a step of an Observer fire reaches the fire's sequencing, the same on
 * the workflow and on `/reflect` (design/observation.md → Steps).
 */

import type { ObserverStepError } from "./step-error.js";

/**
 * Why a step failed after its retries: an error it returned, `timed_out` when
 * it ran past its start-to-close timeout, `worker_lost` when its heartbeats
 * stopped (the worker died), or `internal` for anything else it threw. A kind,
 * never a message: failures pass through workflow history.
 */
export type StepFailureKind = ObserverStepError["kind"] | "timed_out" | "worker_lost" | "internal";

/** A step that failed after its retries: which, and why. */
export interface StepFailure {
  step: string;
  kind: StepFailureKind;
}

/** A step's value, or the failure it ended with after its retries. */
export type Settled<T> = { ok: true; value: T } | { ok: false; failure: StepFailure };

/** Where the sequencing logs: the workflow's `log`, or the process logger. */
export interface ObserverLog {
  debug(message: string, attrs: Record<string, unknown>): void;
  info(message: string, attrs: Record<string, unknown>): void;
  warn(message: string, attrs: Record<string, unknown>): void;
}
