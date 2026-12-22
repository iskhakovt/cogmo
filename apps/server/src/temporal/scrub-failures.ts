/**
 * Keeps what an activity threw out of workflow history
 * (design/orchestration-temporal.md → Errors). History records an activity's
 * failure with its message, stack and cause chain, and a thrown error can
 * carry content: a failed statement's message lists its bound parameters, a
 * provider's echoes the request. This activity interceptor, on every activity
 * the worker runs, logs the error's class, codes and stack frames
 * (`loggableError`) with the activity's ids, and rethrows a failure that
 * holds only:
 *
 * - an `ApplicationFailure`'s type, retry flags and details, which
 *   `resultActivity` sets to the error's kind and the typed error;
 * - for any other throw, the error's class name as the type and a generic
 *   message, retryable;
 * - for a cancellation thrown once the activity's cancellation has fired, a
 *   `CancelledFailure` or an abort error (the SDK's `isAbortError`) of its
 *   own, so the worker reports the cancellation, pause or reset it would
 *   have; any other throw after the abort fails as itself.
 *
 * No message of the original, no stack and no cause reach the failure.
 */

import type { Context } from "@temporalio/activity";
import { ApplicationFailure, CancelledFailure, CompleteAsyncError } from "@temporalio/common";
import { isAbortError } from "@temporalio/common/lib/type-helpers";
import type { ActivityInterceptorsFactory } from "@temporalio/worker";
import type { Logger } from "pino";
import { loggableError } from "../util/loggable-error.js";

const UNTYPED_MESSAGE = "activity failed; the worker logged its error";
const CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

export function scrubActivityFailures(logger: Logger): ActivityInterceptorsFactory {
  return (ctx) => ({
    inbound: {
      execute: async (input, next) => {
        try {
          return await next(input);
        } catch (error) {
          throw scrubbedOrGeneric(error, ctx, logger);
        }
      },
    },
  });
}

/** {@link scrubbed}, or a generic failure for a thrown value whose own accessors throw. */
function scrubbedOrGeneric(error: unknown, ctx: Context, logger: Logger): unknown {
  try {
    return scrubbed(error, ctx, logger);
  } catch {
    logger.error(
      { err: loggableError(error), ...idsOf(ctx) },
      "activity failed with an error that can't be read",
    );
    return untypedFailure("Error");
  }
}

function idsOf(ctx: Context) {
  const { activityId, activityType, attempt, workflowExecution } = ctx.info;
  return {
    workflowId: workflowExecution?.workflowId,
    runId: workflowExecution?.runId,
    activityId,
    activityType,
    attempt,
  };
}

function untypedFailure(type: string): Error {
  return withoutStack(
    ApplicationFailure.create({ type, message: UNTYPED_MESSAGE, nonRetryable: false }),
  );
}

function scrubbed(error: unknown, ctx: Context, logger: Logger): unknown {
  if (error instanceof CompleteAsyncError) return error;
  const { activityType } = ctx.info;
  const ids = idsOf(ctx);
  // Once cancelled, the worker keys its verdict on the class of the throw
  // (`Activity.run`, @temporalio/worker): a `CancelledFailure` becomes the
  // cancellation, a pause or a reset by the cancellation's details; an abort
  // error becomes a cancellation with no failure of its own. The same class
  // goes on, carrying no text, so the verdict is the worker's.
  if (ctx.cancellationSignal.aborted && error instanceof CancelledFailure) {
    logger.warn({ err: loggableError(error), ...ids }, "activity cancelled");
    return withoutStack(new CancelledFailure(`${activityType} cancelled`));
  }
  if (ctx.cancellationSignal.aborted && isAbortError(error)) {
    logger.warn({ err: loggableError(error), ...ids }, "activity cancelled");
    const aborted = new Error(`${activityType} aborted`);
    aborted.name = "AbortError";
    return withoutStack(aborted);
  }
  if (error instanceof ApplicationFailure) {
    logger.warn({ err: loggableError(error), ...ids }, "activity failed");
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
  logger.error({ err: loggableError(error), ...ids }, "activity failed");
  return untypedFailure(className(error));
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
