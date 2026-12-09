/**
 * `pipeline-gate-waiter`: sleeps out a gate's timeout, reminding the run's
 * conversation once per reminder, then emits the timeout's
 * `pipeline/gate.resolved`. One run per gate, cancelled by the gate's
 * `pipeline/gate.settled`.
 *
 * The cancel is an optimization: before each reminder and before the timeout
 * the waiter reads whether the run is still parked on its gate, and ends
 * without firing when it isn't. The timeout resolution is emitted, not
 * applied: `pipeline-gate-resolver` owns the `waiting_gate` transition for
 * taps and timeouts alike, which is what picks a winner when both land.
 */

import { log, proxyActivities, sleep } from "@temporalio/workflow";
import type { PipelineGateDecision } from "../../inngest/events.js";
import { rethrowUnlessActivityFailure } from "../../temporal/activity-failure.js";
import type { FlowActivities } from "../../temporal/flow/activities.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { PipelineGateActivities } from "./gate-functions.js";
import { reminderCount, reminderText, timeoutDecision } from "./gate-waiter.js";

const { notifyPipelineGate } = proxyActivities<PipelineGateActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 5 },
});

const { isPipelineGateParked } = proxyActivities<PipelineGateActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
});

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

type GateWaiterResult =
  | { kind: "timed_out"; gateKey: string; decision: PipelineGateDecision }
  /** The run left the gate before the waiter fired. */
  | { kind: "left_gate"; gateKey: string };

export async function pipelineGateWaiterWorkflow(
  event: FlowEventOf<"pipeline/gate.pending">,
): Promise<GateWaiterResult> {
  const gate = event.data;
  const { runId, gateKey, conversationId, timeoutMs, onTimeout } = gate;
  const reminders = reminderCount(onTimeout);

  // A check that fails for good reads as parked: a spare reminder is harmless,
  // and the resolver's conditional flip turns a spare timeout into `stale`.
  async function parked(): Promise<boolean> {
    try {
      return await isPipelineGateParked({ runId, gateKey });
    } catch (error) {
      rethrowUnlessActivityFailure(error);
      log.warn("pipeline gate check failed after retries; firing", { runId, gateKey });
      return true;
    }
  }

  for (let i = 1; i <= reminders; i++) {
    await sleep(timeoutMs);
    if (!(await parked())) return { kind: "left_gate", gateKey };
    // A reminder is a courtesy: one that fails for good is dropped, never
    // allowed to fail the waiter and keep the gate from its timeout action.
    try {
      await notifyPipelineGate({ conversationId, text: reminderText(gate, i, reminders) });
    } catch (error) {
      rethrowUnlessActivityFailure(error);
      log.warn("pipeline gate reminder not delivered after retries", { runId, gateKey, i });
    }
  }
  await sleep(timeoutMs);
  if (!(await parked())) return { kind: "left_gate", gateKey };

  const decision = timeoutDecision(onTimeout);
  await emit([
    {
      name: "pipeline/gate.resolved",
      id: `${event.id}:pipeline-gate-waiter:emit-timeout-resolution`,
      data: { runId, gateKey, conversationId, decision },
    },
  ]);
  return { kind: "timed_out", gateKey, decision };
}
