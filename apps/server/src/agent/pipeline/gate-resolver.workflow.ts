/**
 * `pipeline-gate-resolver`: applies one `pipeline/gate.resolved` in one
 * activity, then tells the run's conversation (`gate-resolver.ts`). It runs on
 * the run's lane, one resolution at a time per run, and claims the gate under
 * its own workflow id, so a retried activity recognises its own claim. The next
 * stage and the waiter's cancel are owed in the resolution's transaction.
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
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { PipelineGateActivities } from "./gate-functions.js";
import { failedResolutionNotice, gateNotice, timeoutWaiterOf } from "./gate-resolver.js";
import type { GateNotice } from "./notify-gate.js";
import type { FailedResolutionInspection, ResolveGateOutcome } from "./resolve-gate.js";

const { resolvePipelineGate, notifyPipelineGate } = proxyActivities<PipelineGateActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 3 },
});

const { inspectFailedPipelineGate } = proxyActivities<PipelineGateActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 2 },
});

/** Send the notice, if there is one. It is never worth failing a committed resolution. */
async function notify(
  notice: GateNotice | null,
  gate: { runId: string; gateKey: string },
  logContext: Record<string, string>,
): Promise<void> {
  if (notice === null) return;
  try {
    await notifyPipelineGate({ ...gate, notice });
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
    await notify(failedResolutionNotice(decision, inspection), gate, logContext);
    return inspection;
  }
  await notify(gateNotice(decision, outcome), gate, logContext);
  return outcome;
}
