/**
 * How an Observer activity fails (design/observation.md → Steps). Activity
 * code only: workflow code never imports this module.
 */

import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { logger } from "../../../logger.js";

/**
 * Fails an activity without the message of what it threw, which can carry a
 * statement's bound parameters (a turn's facts, a rule's text): the worker
 * logs the error, and history keeps the step's name. These pass unchanged: a
 * failure `resultActivity` typed, whose message is its kind; a
 * `CancelledFailure`. Once `signal`, the activity's cancellation, has aborted,
 * whatever the work threw becomes a `CancelledFailure` with no message of its
 * own, which the worker reports as the cancellation.
 */
export async function withoutContent<T>(
  step: string,
  work: Promise<T>,
  signal: AbortSignal | null,
): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof ApplicationFailure || error instanceof CancelledFailure) throw error;
    if (signal?.aborted === true) throw new CancelledFailure(`${step} cancelled`);
    logger.error({ err: error, step }, "observer: step failed");
    throw ApplicationFailure.create({ message: `${step} failed; the worker logged its error` });
  }
}
