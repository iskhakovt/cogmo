/**
 * `observer`: one Observer fire per `conversation/idle`, one at a time per
 * conversation on its lane. Each step is an activity; one that fails after
 * its retries costs its phase, read here as a value (`runObserver`).
 */

import { log, proxyActivities, workflowInfo } from "@temporalio/workflow";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import { readStepFailure } from "./observation/read-step-failure.js";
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

export async function observerWorkflow(
  event: FlowEventOf<"conversation/idle">,
): Promise<ObserverResult> {
  return runObserver(
    {
      conversationId: event.data.conversationId,
      triggeredBy: "idle",
      runId: workflowInfo().workflowId,
    },
    observerSteps(calls, readStepFailure),
    log,
  );
}
