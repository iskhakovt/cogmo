/**
 * `/reflect`: one Observer fire, run in-process over direct calls, so the
 * digest comes back in the same reply rather than asking the user to poll
 * `/learned`. The calls have no retries, and a failing step's error reaches
 * the caller, so the user sees it rather than a fire reported with a failed
 * phase: an `ObserverStepError` as the same typed kind the workflow reads, and
 * an unexpected throw as it was thrown, where the workflow reads `internal`.
 * The turns past its cap go to a follow-up on the conversation's lane; one that
 * can't be sent is reported beside the digest.
 * It runs beside the conversation's lane, not on it; the turn rows' guarded
 * transitions keep a concurrent idle fire from applying a turn twice.
 */

import { randomUUID } from "node:crypto";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { loggableError } from "../../util/loggable-error.js";
import { type ObserverResult, observerSteps, runObserver } from "./observer.js";
import { createObserverCalls, type ObserverDeps, observerLog } from "./observer-function.js";

export interface TriggerReflectionDeps extends ObserverDeps {
  /** Sends the follow-up that reads the turns this fire leaves. */
  publisher: EventPublisher;
}
/** The fire's result, and whether the follow-up it asked for, if any, was sent. */
export type TriggerReflectionResult = ObserverResult & { followUpSent: boolean };

export async function triggerReflection(
  conversationId: string,
  deps: TriggerReflectionDeps,
): Promise<TriggerReflectionResult> {
  const steps = observerSteps(createObserverCalls(deps), (_step, error) => {
    throw error;
  });
  let followUpSent = true;
  const result = await runObserver(
    { conversationId, triggeredBy: "manual", runId: randomUUID(), chain: 0 },
    steps,
    async (event) => {
      // The fire is done and recorded by now, so its digest still goes out.
      try {
        await deps.publisher.send(event);
      } catch (err) {
        followUpSent = false;
        observerLog.warn("observer: follow-up not sent", {
          conversationId,
          err: loggableError(err),
        });
      }
    },
    observerLog,
  );
  return { ...result, followUpSent };
}
