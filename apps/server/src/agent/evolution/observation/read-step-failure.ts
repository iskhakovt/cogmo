/**
 * An Observer activity's failure after its retries, as the kind the fire's
 * sequencing matches (design/observation.md → Steps). Workflow code: imports
 * Temporal's workflow-safe packages and pure modules only.
 */

import { TimeoutFailure, TimeoutType } from "@temporalio/common";
import {
  readActivityFailure,
  rethrowUnlessActivityFailure,
} from "../../../temporal/activity-failure.js";
import type { StepFailure } from "./settled.js";
import { ObserverStepErrorSchema } from "./step-error.js";

/**
 * A heartbeat timeout reads as `worker_lost`, any other timeout as
 * `timed_out`, an error the step returned as its kind, and anything else it
 * threw as `internal`. A cancellation, or an error that is no activity's
 * failure, rethrows.
 */
export function readStepFailure(step: string, error: unknown): StepFailure {
  rethrowUnlessActivityFailure(error);
  if (error.cause instanceof TimeoutFailure) {
    const lost = error.cause.timeoutType === TimeoutType.HEARTBEAT;
    return { step, kind: lost ? "worker_lost" : "timed_out" };
  }
  return { step, kind: readActivityFailure(error, ObserverStepErrorSchema).kind };
}
