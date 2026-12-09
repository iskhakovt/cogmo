/**
 * Reading failures in workflow code. Bundled into the workflow sandbox, so it
 * imports only Temporal's workflow-safe packages and Zod.
 */

import { ActivityFailure, ApplicationFailure, isCancellation } from "@temporalio/workflow";
import type { z } from "zod";
import type { ApplicationFailureInfo } from "./flow/types.js";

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
 * Rethrow `error` unless it is an activity's failure: a cancellation of the
 * workflow, or anything that isn't an activity's failure, is never the
 * failure a workflow's catch is designed for.
 */
export function rethrowUnlessActivityFailure(error: unknown): asserts error is ActivityFailure {
  if (isCancellation(error) || !(error instanceof ActivityFailure)) {
    throw error;
  }
}

/**
 * An activity's failure as the error union `resultActivity` threw it, parsed
 * by `schema`, for an exhaustive match. A failure it didn't type, a bug's
 * throw or a timeout, reads as `internal`. A cancellation, or an error that
 * isn't an activity's failure, is rethrown.
 *
 * @public read by domain workflows from migration slice 2 on.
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
