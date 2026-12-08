/**
 * `pipeline-gate-waiter`: sleeps out a gate's timeout, reminding the run's
 * conversation once per reminder, then emits the timeout's
 * `pipeline/gate.resolved`. One run per gate, cancelled by the gate's
 * `pipeline/gate.settled`.
 *
 * The timeout resolution is emitted, not applied: `pipeline-gate-resolver`
 * owns the `waiting_gate` transition for taps and timeouts alike, which is
 * what picks a winner when both land.
 */

import { ActivityFailure, isCancellation, log, proxyActivities, sleep } from "@temporalio/workflow";
import type { PipelineGateDecision } from "../../inngest/events.js";
import type { FlowActivities } from "../../temporal/flow/activities.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { PipelineGateActivities } from "./gate-functions.js";
import { reminderCount, reminderText, timeoutDecision } from "./gate-waiter.js";

const { notifyPipelineGate } = proxyActivities<PipelineGateActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 5 },
});

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

export async function pipelineGateWaiterWorkflow(
  event: FlowEventOf<"pipeline/gate.pending">,
): Promise<{ gateKey: string; decision: PipelineGateDecision }> {
  const gate = event.data;
  const { runId, gateKey, conversationId, timeoutMs, onTimeout } = gate;
  const reminders = reminderCount(onTimeout);

  for (let i = 1; i <= reminders; i++) {
    await sleep(timeoutMs);
    // A reminder is a courtesy: one that fails for good is dropped, never
    // allowed to fail the waiter and keep the gate from its timeout action.
    try {
      await notifyPipelineGate({ conversationId, text: reminderText(gate, i, reminders) });
    } catch (error) {
      if (isCancellation(error) || !(error instanceof ActivityFailure)) throw error;
      log.warn("pipeline gate reminder not delivered after retries", { runId, gateKey, i });
    }
  }
  await sleep(timeoutMs);

  const decision = timeoutDecision(onTimeout);
  await emit([
    {
      name: "pipeline/gate.resolved",
      id: `${event.id}:pipeline-gate-waiter:emit-timeout-resolution`,
      data: { runId, gateKey, conversationId, decision },
    },
  ]);
  return { gateKey, decision };
}
