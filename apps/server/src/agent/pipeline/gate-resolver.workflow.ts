/**
 * `pipeline-gate-resolver`: applies one `pipeline/gate.resolved` in one
 * activity, then sends its follow-ups (`gate-resolver.ts`). It runs on the
 * run's lane, one resolution at a time per run, and claims the gate under its
 * own workflow id, so a retried activity recognises its own claim.
 *
 * A resolution that fails for good is inspected on the same lane, and the
 * inspection fails a timed-out run still parked in the same transaction, so
 * a tap is never failed.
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
  isTap,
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
  conversationId: string,
  logContext: Record<string, string>,
): Promise<void> {
  if (followUps.events.length > 0) await emit(followUps.events);
  if (followUps.notice === null) return;
  try {
    await notifyPipelineGate({ conversationId, text: followUps.notice });
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.warn("pipeline gate notice not delivered after retries", logContext);
  }
}

export async function pipelineGateResolverWorkflow(
  event: FlowEventOf<"pipeline/gate.resolved">,
): Promise<ResolveGateOutcome | FailedResolutionInspection> {
  const { runId, gateKey, conversationId, decision } = event.data;
  const resolverRunId = workflowInfo().workflowId;
  const logContext = { runId, gateKey, decision };
  let outcome: ResolveGateOutcome;
  try {
    outcome = await resolvePipelineGate({ runId, gateKey, decision, resolverRunId });
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    const failure = applicationFailureOf(error);
    log.error("gate resolution failed after retries", { ...logContext, failure: failure?.type });
    const inspection = await inspectFailedPipelineGate({
      runId,
      gateKey,
      resolverRunId,
      failParkedRunWith: isTap(decision)
        ? null
        : { reason: "gate_resolution_error", detail: failure?.type ?? null },
    });
    await send(failedResolutionFollowUps(event, inspection), conversationId, logContext);
    return inspection;
  }
  await send(gateFollowUps(event, outcome), conversationId, logContext);
  return outcome;
}
