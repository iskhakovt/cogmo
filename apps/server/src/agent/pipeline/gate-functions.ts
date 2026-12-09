/**
 * A gate checkpoint's Temporal functions and their activities
 * (design/pipelines.md → Execution Model). The stage runner parks the run and
 * emits `pipeline/gate.pending`; the waiter sleeps out its timeout and emits
 * the timeout's `pipeline/gate.resolved`; the resolver applies taps and
 * timeouts alike, one at a time per run, and the store's conditional
 * `waiting_gate → running` flip picks the winner.
 */

import { buildPipelineGatePendingEvent, pipelineGateKey } from "../../inngest/events.js";
import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import { isGateParked } from "./is-gate-parked.js";
import {
  type FailedResolutionInspection,
  type GateClaimArgs,
  inspectFailedResolution,
  type ResolveGateArgs,
  type ResolveGateDeps,
  type ResolveGateOutcome,
  resolveGate,
} from "./resolve-gate.js";
import type { PipelineRunFailure } from "./run-failure.js";
import type { PipelineRunStore } from "./store/index.js";
import { parseDurationMs, type Stage } from "./types.js";

export function pipelineGateFunctions(): RegisteredFunction[] {
  return [
    // A one-shot waiter per gate, cancelled once a resolution of that gate
    // commits: a resolution that fails before committing leaves it armed.
    defineFunction({
      id: "pipeline-gate-waiter",
      trigger: "pipeline/gate.pending",
      workflowType: "pipelineGateWaiterWorkflow",
      idempotency: (event) => event.data.gateKey,
      cancelOn: { event: "pipeline/gate.settled", key: (data) => data.gateKey },
    }),
    // One resolution at a time per run, so a tap and a timeout queue and the
    // second reads `stale`.
    defineFunction({
      id: "pipeline-gate-resolver",
      trigger: "pipeline/gate.resolved",
      workflowType: "pipelineGateResolverWorkflow",
      concurrency: { key: (data) => data.runId, limit: 1 },
    }),
  ];
}

/** The `pipeline/gate.pending` of a run parked at a gate stage, keyed on the gate. */
export function gatePendingEvent(args: {
  runId: string;
  conversationId: string;
  pipelineName: string;
  stageId: string;
  iteration: number;
  gate: NonNullable<Stage["gate"]>;
}) {
  const { runId, conversationId, pipelineName, stageId, iteration, gate } = args;
  return buildPipelineGatePendingEvent({
    runId,
    gateKey: pipelineGateKey(runId, stageId, iteration),
    conversationId,
    pipelineName,
    stageId,
    timeoutMs: parseDurationMs(gate.timeout),
    onTimeout: gate.onTimeout,
  });
}

export interface PipelineGateActivities {
  /** Apply a resolution; `resolverRunId` is the resolving workflow's id. */
  resolvePipelineGate(args: ResolveGateArgs): Promise<ResolveGateOutcome>;
  /** Where the run stands after a resolution failed for good; fails a still-parked run when asked. */
  inspectFailedPipelineGate(
    args: GateClaimArgs & { failParkedRunWith: PipelineRunFailure | null },
  ): Promise<FailedResolutionInspection>;
  /** Whether the run is still parked on the gate: the waiter's check before it fires. */
  isPipelineGateParked(args: { runId: string; gateKey: string }): Promise<boolean>;
  /** Tell the run's conversation about its gate. */
  notifyPipelineGate(args: { conversationId: string; text: string }): Promise<void>;
}

export interface PipelineGateActivityDeps extends ResolveGateDeps {
  runStore: ResolveGateDeps["runStore"] & Pick<PipelineRunStore, "failRun" | "getRun">;
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation">;
}

export function createPipelineGateActivities(
  deps: PipelineGateActivityDeps,
): PipelineGateActivities {
  return {
    resolvePipelineGate: (args) => resolveGate(deps, args),
    inspectFailedPipelineGate: (args) => inspectFailedResolution(deps, args),
    isPipelineGateParked: (args) => isGateParked(deps, args),
    notifyPipelineGate: ({ conversationId, text }) =>
      deps.deliveryRouter.notifyConversation(conversationId, text),
  };
}
