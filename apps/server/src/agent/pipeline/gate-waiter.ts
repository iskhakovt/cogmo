/**
 * What `pipeline-gate-waiter` sleeps out and decides. Pure, so its workflow
 * bundles it (`gate-waiter.workflow.ts`).
 *
 * `remind` sleeps one full timeout per reminder, nudges the run's
 * conversation, and after the last reminder sleeps once more before applying
 * `finalAction` — so a gate waits `timeout × (maxReminders + 1)` in total,
 * the same bound the compiler's one-year park ceiling is checked against.
 */

import type {
  PipelineGatePendingData,
  PipelineGateTimeoutDecision,
} from "../../temporal/events.js";

export function reminderCount(onTimeout: PipelineGatePendingData["onTimeout"]): number {
  return onTimeout.kind === "remind" ? onTimeout.maxReminders : 0;
}

export function timeoutDecision(
  onTimeout: PipelineGatePendingData["onTimeout"],
): PipelineGateTimeoutDecision {
  const action = onTimeout.kind === "remind" ? onTimeout.finalAction : onTimeout.kind;
  return action === "proceed" ? "timeout_proceed" : "timeout_abort";
}
