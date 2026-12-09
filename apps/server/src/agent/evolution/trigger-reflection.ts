/**
 * `/reflect`: one Observer fire, run in-process over direct calls, so the
 * digest comes back in the same reply rather than asking the user to poll
 * `/learned`. The calls have no retries, so a failing step's error reaches the
 * caller, typed as the activity's would be, and the user sees it, rather than
 * a fire reported with a failed phase. It runs beside the conversation's lane, not on it; the
 * turn rows' guarded transitions keep a concurrent idle fire from applying a
 * turn twice.
 */

import { randomUUID } from "node:crypto";
import { type ObserverResult, observerSteps, runObserver } from "./observer.js";
import { createObserverCalls, type ObserverDeps, observerLog } from "./observer-function.js";

export type TriggerReflectionDeps = ObserverDeps;
export type TriggerReflectionResult = ObserverResult;

export async function triggerReflection(
  conversationId: string,
  deps: TriggerReflectionDeps,
): Promise<TriggerReflectionResult> {
  const steps = observerSteps(createObserverCalls(deps), (_step, error) => {
    throw error;
  });
  return runObserver(
    { conversationId, triggeredBy: "manual", runId: randomUUID() },
    steps,
    observerLog,
  );
}
