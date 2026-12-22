/**
 * Best-effort pipeline notice that keeps its step's retries. The catch wraps
 * the step, so only a notice that failed permanently (`StepError`) is logged
 * and dropped: a notice is never worth failing a function that has already
 * committed the run's state. Anything else propagates.
 */

import { StepError } from "inngest";
import type { Durable } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import { loggableError } from "../../util/loggable-error.js";

const log = logger.child({ component: "pipeline.notify" });

export async function notifyAfterRetries(
  step: Pick<Durable, "run">,
  stepId: string,
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation">,
  conversationId: string,
  text: string,
  /** Identifies the run behind the notice in the drop log (run id, gate key, stage). */
  logContext: Readonly<Record<string, string | number>>,
): Promise<void> {
  try {
    await step.run(stepId, () => deliveryRouter.notifyConversation(conversationId, text));
  } catch (error) {
    if (!(error instanceof StepError)) throw error;
    log.warn(
      { ...logContext, err: loggableError(error), conversationId, stepId },
      "pipeline notice not delivered after retries",
    );
  }
}
