/**
 * `pipeline-gate-waiter`: sleeps out a gate's timeout, reminding the run's
 * conversation once per reminder, then emits the timeout's
 * `pipeline/gate.resolved`, which names this waiter. One run per waiter
 * generation, cancelled by the `pipeline/gate.settled` of the claim that found
 * it.
 *
 * The cancel is an optimization: before each reminder and before the timeout
 * the waiter reads whether the run is still parked on its gate with it as the
 * current waiter, and ends without firing when it isn't. A check out of
 * attempts proves neither: it sends no reminder, and lets the timeout through.
 * The timeout is emitted, not applied: `pipeline-gate-resolver` owns the
 * `waiting_gate` transition for taps and timeouts alike, and applies a timeout
 * only from the run's current waiter, under the row lock.
 */

import { log, proxyActivities, sleep } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { PipelineGateTimeoutDecision } from "../../inngest/events.js";
import { rethrowUnlessActivityFailure } from "../../temporal/activity-failure.js";
import type { FlowActivities } from "../../temporal/flow/activities.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { PipelineGateActivities } from "./gate-functions.js";
import { reminderCount, timeoutDecision } from "./gate-waiter.js";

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
  | { kind: "timed_out"; gateKey: string; decision: PipelineGateTimeoutDecision }
  /** The run left the gate, or moved to another waiter, before this one fired. */
  | { kind: "left_gate"; gateKey: string };

export async function pipelineGateWaiterWorkflow(
  event: FlowEventOf<"pipeline/gate.pending">,
): Promise<GateWaiterResult> {
  const { runId, gateKey, waiter, conversationId, timeoutMs, onTimeout } = event.data;
  const reminders = reminderCount(onTimeout);

  async function check(): Promise<"parked" | "left" | "unknown"> {
    try {
      return (await isPipelineGateParked({ runId, gateKey, waiter })) ? "parked" : "left";
    } catch (error) {
      rethrowUnlessActivityFailure(error);
      log.warn("pipeline gate check failed after retries", { runId, gateKey, waiter });
      return "unknown";
    }
  }

  // A reminder is a courtesy: one that fails for good is dropped, never
  // allowed to fail the waiter and keep the gate from its timeout action.
  async function remind(index: number): Promise<void> {
    try {
      await notifyPipelineGate({
        runId,
        gateKey,
        notice: { kind: "reminder", index, total: reminders },
      });
    } catch (error) {
      rethrowUnlessActivityFailure(error);
      log.warn("pipeline gate reminder not delivered after retries", {
        runId,
        gateKey,
        waiter,
        index,
      });
    }
  }

  for (let i = 1; i <= reminders; i++) {
    await sleep(timeoutMs);
    // A superseded waiter reminds beside its successor, so one that can't tell
    // stays quiet.
    const waiting = await match(await check())
      .with("parked", async () => {
        await remind(i);
        return true;
      })
      .with("unknown", async () => true)
      .with("left", async () => false)
      .exhaustive();
    if (!waiting) return { kind: "left_gate", gateKey };
  }
  await sleep(timeoutMs);
  const fires = match(await check())
    .with("parked", "unknown", () => true)
    .with("left", () => false)
    .exhaustive();
  if (!fires) return { kind: "left_gate", gateKey };

  const decision = timeoutDecision(onTimeout);
  await emit([
    {
      name: "pipeline/gate.resolved",
      id: `${event.id}:pipeline-gate-waiter:emit-timeout-resolution`,
      data: { runId, gateKey, conversationId, decision, waiter },
    },
  ]);
  return { kind: "timed_out", gateKey, decision };
}
