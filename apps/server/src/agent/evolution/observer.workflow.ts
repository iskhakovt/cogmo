/**
 * `observer` and `observer-backlog`: one Observer fire per `conversation/idle`
 * or `observer/backlog`, one at a time per conversation on the lane they share.
 * Each step is an activity; one that fails after its retries costs its phase,
 * read here as a value (`runObserver`).
 */

import {
  isCancellation,
  log,
  patched,
  proxyActivities,
  sleep,
  workflowInfo,
} from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { EmittedEvent, FlowActivities } from "../../temporal/flow/activities.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import { backlogEvent, followUpAfterFailure, followUpEvent } from "./observation/follow-up.js";
import { readStepFailure } from "./observation/read-step-failure.js";
import {
  type ObserverCalls,
  type ObserverResult,
  type ObserverRun,
  observerSteps,
  runObserver,
} from "./observer.js";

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
  // Keyed on the execution: a rebuilt Temporal can start a workflow id again,
  // for a fire of its own.
  recordObserverEvent: (args) => {
    const { workflowId, runId } = workflowInfo();
    return store.recordObserverEvent({ ...args, runId: `${workflowId}@${runId}` });
  },
};

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

/** Emits a follow-up. A run recorded before follow-ups existed replays without one. */
async function sendFollowUp(event: EmittedEvent): Promise<void> {
  if (patched("observer-follow-ups")) await emit([event]);
}

function runOf(
  event: FlowEventOf<"conversation/idle"> | FlowEventOf<"observer/backlog">,
): ObserverRun {
  const { conversationId } = event.data;
  const runId = workflowInfo().workflowId;
  return match(event)
    .returnType<ObserverRun>()
    .with({ name: "conversation/idle" }, () => ({
      conversationId,
      runId,
      triggeredBy: "idle",
      chain: 0,
    }))
    .with({ name: "observer/backlog" }, ({ data }) => ({
      conversationId,
      runId,
      triggeredBy: "follow_up",
      chain: data.chain,
    }))
    .exhaustive();
}

/**
 * A fire that fails as a whole (its model doesn't resolve, its audit row can't
 * be written) leaves its turns where they were, so it asks for a delayed
 * follow-up before it fails.
 */
export async function observerWorkflow(
  event: FlowEventOf<"conversation/idle"> | FlowEventOf<"observer/backlog">,
): Promise<ObserverResult> {
  const run = runOf(event);
  try {
    return await runObserver(run, observerSteps(calls, readStepFailure), sendFollowUp, log);
  } catch (error) {
    if (isCancellation(error)) throw error;
    const followUp = followUpAfterFailure(run);
    log.warn("observer: fire failed", {
      conversationId: run.conversationId,
      chain: run.chain,
      followUp: followUp.kind,
    });
    const next = followUpEvent(run, followUp);
    if (next !== null) await sendFollowUp(next);
    throw error;
  }
}

/** `observer-backlog-delay`: hold a follow-up on a server timer, then send it. */
export async function observerBacklogDelayWorkflow(
  event: FlowEventOf<"observer/backlog-delayed">,
): Promise<void> {
  await sleep(event.data.delaySeconds * 1000);
  await emit([backlogEvent(event.data)]);
}
