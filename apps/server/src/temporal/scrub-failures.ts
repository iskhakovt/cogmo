/**
 * Keeps what an activity threw out of workflow history
 * (design/orchestration-temporal.md → Errors). History records an activity's
 * failure with its message, stack and cause chain, and a thrown error can
 * carry content: a failed statement's message lists its bound parameters, a
 * provider's echoes the request. This activity interceptor, on every activity
 * the worker runs, logs the error as thrown with the activity's ids and
 * rethrows a failure that holds only:
 *
 * - an `ApplicationFailure`'s type, retry flags and details, which
 *   `resultActivity` sets to the error's kind and the typed error;
 * - for any other throw, the error's class name as the type and a generic
 *   message, retryable as the SDK makes any untyped throw;
 * - once the activity's cancellation has fired, a `CancelledFailure`, which
 *   the worker reports as the cancellation.
 *
 * No message of the original, no stack and no cause reach the failure.
 */

import type { Context } from "@temporalio/activity";
import { ApplicationFailure, CancelledFailure, CompleteAsyncError } from "@temporalio/common";
import type { ActivityInterceptorsFactory } from "@temporalio/worker";
import type { Logger } from "pino";

const UNTYPED_MESSAGE = "activity failed; the worker logged its error";
const CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

export function scrubActivityFailures(logger: Logger): ActivityInterceptorsFactory {
  return (ctx) => ({
    inbound: {
      execute: async (input, next) => {
        try {
          return await next(input);
        } catch (error) {
          throw scrubbed(error, ctx, logger);
        }
      },
    },
  });
}

function scrubbed(error: unknown, ctx: Context, logger: Logger): unknown {
  if (error instanceof CompleteAsyncError) return error;
  const { activityId, activityType, attempt, workflowExecution } = ctx.info;
  const ids = {
    workflowId: workflowExecution?.workflowId,
    runId: workflowExecution?.runId,
    activityId,
    activityType,
    attempt,
  };
  if (!(error instanceof ApplicationFailure) && ctx.cancellationSignal.aborted) {
    logger.debug({ err: error, ...ids }, "activity cancelled");
    return withoutStack(new CancelledFailure(`${activityType} cancelled`));
  }
  if (error instanceof ApplicationFailure) {
    logger.warn({ err: error, ...ids }, "activity failed");
    const type = error.type ?? "ApplicationFailure";
    return withoutStack(
      ApplicationFailure.create({
        type,
        message: type,
        nonRetryable: error.nonRetryable ?? false,
        details: [...(error.details ?? [])],
        ...(error.nextRetryDelay != null && { nextRetryDelay: error.nextRetryDelay }),
        ...(error.category != null && { category: error.category }),
      }),
    );
  }
  logger.error({ err: error, ...ids }, "activity failed");
  return withoutStack(
    ApplicationFailure.create({
      type: className(error),
      message: UNTYPED_MESSAGE,
      nonRetryable: false,
    }),
  );
}

/** The thrown value's class name, as the SDK types an untyped throw; `Error` when it has none fit to record. */
function className(error: unknown): string {
  const name = error instanceof Error ? error.constructor.name : "";
  return CLASS_NAME.test(name) ? name : "Error";
}

function withoutStack<E extends Error>(error: E): E {
  error.stack = "";
  return error;
}
