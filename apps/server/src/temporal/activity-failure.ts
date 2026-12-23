/**
 * Reading failures in workflow code. Bundled into the workflow sandbox, so it
 * imports only Temporal's workflow-safe packages and Zod.
 */

import {
  ActivityFailure,
  ApplicationFailure,
  isCancellation,
  TimeoutFailure,
} from "@temporalio/workflow";
import type { z } from "zod";
import type { ApplicationFailureInfo } from "./flow/types.js";

/**
 * An activity's failure out of attempts: a remote activity's `ActivityFailure`
 * around the failure it ended with, or a local activity's own failure, which
 * reaches the workflow unwrapped, an `ApplicationFailure` or a `TimeoutFailure`.
 */
export type ActivityFailed = ActivityFailure | ApplicationFailure | TimeoutFailure;

/** The first `ApplicationFailure` on an error's cause chain, as type and details. */
export function applicationFailureOf(error: unknown): ApplicationFailureInfo | null {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof ApplicationFailure) {
      return { type: cause.type ?? "Error", details: [...(cause.details ?? [])] };
    }
  }
  return null;
}

/**
 * Rethrow `error` unless it is an activity's failure, remote or local: a
 * cancellation of the workflow, or anything that isn't an activity's failure,
 * is never the failure a workflow's catch is designed for.
 */
export function rethrowUnlessActivityFailure(error: unknown): asserts error is ActivityFailed {
  const failed =
    error instanceof ActivityFailure ||
    error instanceof ApplicationFailure ||
    error instanceof TimeoutFailure;
  if (isCancellation(error) || !failed) {
    throw error;
  }
}

/** The failure an activity ended with: an `ActivityFailure`'s cause, a local activity's failure itself. */
export function activityCauseOf(error: ActivityFailed): Error | undefined {
  return error instanceof ActivityFailure ? error.cause : error;
}

/**
 * An activity's failure as the error union `resultActivity` threw it, parsed
 * by `schema`, for an exhaustive match. A failure it didn't type, a bug's
 * throw or a timeout, reads as `internal`. A cancellation, or an error that
 * isn't an activity's failure, is rethrown.
 */
export function readActivityFailure<E extends { kind: string }>(
  error: unknown,
  schema: z.ZodType<E>,
): E | { kind: "internal" } {
  rethrowUnlessActivityFailure(error);
  const failure = applicationFailureOf(error);
  const parsed = schema.safeParse(failure?.details[0]);
  if (failure === null || !parsed.success || parsed.data.kind !== failure.type) {
    return { kind: "internal" };
  }
  return parsed.data;
}
