/**
 * `pipeline-gate-resolver`: applies one `pipeline/gate.resolved` in one
 * activity, then sends its follow-ups (`gate-resolver.ts`). It runs on the
 * run's lane, one resolution at a time per run, and claims the gate under its
 * own workflow id, so a retried activity recognises its own claim.
 *
 * A resolution that fails for good is inspected on the same lane, and the
 * inspection fails a run still parked on the timeout's own waiter in the same
 * transaction, so a tap never fails a run.
 */

import { log, proxyActivities, workflowInfo } from "@temporalio/workflow";
import {
  applicationFailureOf,
  rethrowUnlessActivityFailure,
} from "../../temporal/activity-failure.js";
import type { FlowActivities } from "../../temporal/flow/activities.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { PipelineGateActivities } from "./gate-functions.js";
import {
  failedResolutionFollowUps,
  type GateFollowUps,
  gateFollowUps,
  timeoutWaiterOf,
} from "./gate-resolver.js";
import type { FailedResolutionInspection, ResolveGateOutcome } from "./resolve-gate.js";

const { resolvePipelineGate, notifyPipelineGate } = proxyActivities<PipelineGateActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 3 },
});

const { inspectFailedPipelineGate } = proxyActivities<PipelineGateActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 2 },
});

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

/** Emit the follow-up events, then the notice. A notice is never worth failing a committed resolution. */
async function send(
  followUps: GateFollowUps,
  gate: { runId: string; gateKey: string },
  logContext: Record<string, string>,
): Promise<void> {
  if (followUps.events.length > 0) await emit(followUps.events);
  if (followUps.notice === null) return;
  try {
    await notifyPipelineGate({ ...gate, notice: followUps.notice });
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.warn("pipeline gate notice not delivered after retries", logContext);
  }
}

export async function pipelineGateResolverWorkflow(
  event: FlowEventOf<"pipeline/gate.resolved">,
): Promise<ResolveGateOutcome | FailedResolutionInspection> {
  const { runId, gateKey, decision } = event.data;
  const gate = { runId, gateKey };
  const waiter = timeoutWaiterOf(event.data);
  const resolverRunId = workflowInfo().workflowId;
  const logContext = { runId, gateKey, decision };
  let outcome: ResolveGateOutcome;
  try {
    outcome = await resolvePipelineGate({ ...gate, decision, waiter, resolverRunId });
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    const failure = applicationFailureOf(error);
    log.error("gate resolution failed after retries", { ...logContext, failure: failure?.type });
    const inspection = await inspectFailedPipelineGate({
      ...gate,
      resolverRunId,
      timeout: waiter === null ? null : { waiter, failureType: failure?.type ?? null },
    });
    await send(failedResolutionFollowUps(event, inspection), gate, logContext);
    return inspection;
  }
  await send(gateFollowUps(event, outcome), gate, logContext);
  return outcome;
}
