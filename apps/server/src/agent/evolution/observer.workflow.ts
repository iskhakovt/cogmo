/**
 * `observer`: one Observer fire per `conversation/idle`, one at a time per
 * conversation on its lane. Each step is an activity; one that fails after
 * its retries costs its phase, read here as a value (`runObserver`).
 */

import { log, proxyActivities, workflowInfo } from "@temporalio/workflow";
import {
  applicationFailureOf,
  rethrowUnlessActivityFailure,
} from "../../temporal/activity-failure.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { StepFailure } from "./observation/settled.js";
import { type ObserverCalls, type ObserverResult, observerSteps, runObserver } from "./observer.js";

const RETRY = { maximumAttempts: 2 } as const;

/** Reads and writes in Postgres. */
const store = proxyActivities<ObserverCalls>({ startToCloseTimeout: "1m", retry: RETRY });

/** Calls to a model or to Hindsight, which heartbeat. */
const remote = proxyActivities<ObserverCalls>({
  startToCloseTimeout: "15m",
  heartbeatTimeout: "1m",
  retry: RETRY,
});

const calls: ObserverCalls = {
  loadObserverFire: store.loadObserverFire,
  discoverCorrectionTurns: store.discoverCorrectionTurns,
  observeCorrectionTurn: remote.observeCorrectionTurn,
  recordObservationAttempt: store.recordObservationAttempt,
  consolidateCorrectionRules: remote.consolidateCorrectionRules,
  discoverMemoryTurns: store.discoverMemoryTurns,
  observeMemoryTurn: remote.observeMemoryTurn,
  loadPendingMemoryBatch: store.loadPendingMemoryBatch,
  classifyPendingMemoryBatch: remote.classifyPendingMemoryBatch,
  retainPendingMemoryBatch: remote.retainPendingMemoryBatch,
  deletePendingMemoryBatch: store.deletePendingMemoryBatch,
  recordObserverEvent: store.recordObserverEvent,
};

/** An activity's failure after its retries, with the type its error kept; anything else rethrows. */
function failureOf(step: string, error: unknown): StepFailure {
  rethrowUnlessActivityFailure(error);
  const failure = applicationFailureOf(error);
  const cause = error.cause instanceof Error ? error.cause : error;
  return { step, name: failure?.type ?? cause.name, message: cause.message };
}

export async function observerWorkflow(
  event: FlowEventOf<"conversation/idle">,
): Promise<ObserverResult> {
  return runObserver(
    {
      conversationId: event.data.conversationId,
      triggeredBy: "idle",
      runId: workflowInfo().workflowId,
    },
    observerSteps(calls, failureOf),
    log,
  );
}
