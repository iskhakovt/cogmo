/**
 * A gate checkpoint's Temporal functions and their activities
 * (design/pipelines.md → Execution Model). The stage's job parks the run and
 * owes `pipeline/gate.pending`; the waiter sleeps out its timeout and emits
 * the timeout's `pipeline/gate.resolved`; the resolver applies taps and
 * timeouts alike, one at a time per run, and the store's conditional
 * `waiting_gate → running` flip picks the winner.
 */

import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { activityKey } from "../../temporal/activity-key.js";
import {
  buildPipelineGatePendingEvent,
  pipelineGateKey,
  pipelineGateWaiterKey,
} from "../../temporal/events.js";
import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import { isGateParked } from "./is-gate-parked.js";
import { type NotifyGateArgs, notifyGate } from "./notify-gate.js";
import {
  type FailedResolutionInspection,
  type InspectFailedResolutionArgs,
  inspectFailedResolution,
  type ResolveGateArgs,
  type ResolveGateDeps,
  type ResolveGateOutcome,
  resolveGate,
} from "./resolve-gate.js";
import type { PipelineRunStore } from "./store/index.js";
import { parseDurationMs, type Stage } from "./types.js";

export function pipelineGateFunctions(): RegisteredFunction[] {
  return [
    // One run per waiter generation, cancelled once a resolution of the gate
    // commits under it: one that fails before committing leaves it armed.
    defineFunction({
      id: "pipeline-gate-waiter",
      trigger: "pipeline/gate.pending",
      workflowType: "pipelineGateWaiterWorkflow",
      idempotency: ({ data }) => pipelineGateWaiterKey(data.gateKey, data.waiter),
      cancelOn: {
        event: "pipeline/gate.settled",
        key: (data) => pipelineGateWaiterKey(data.gateKey, data.waiter),
      },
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

/** The `pipeline/gate.pending` of a run parked at a gate stage, for one waiter of that gate. */
export function gatePendingEvent(args: {
  runId: string;
  conversationId: string;
  stageIndex: number;
  iteration: number;
  waiter: number;
  gate: NonNullable<Stage["gate"]>;
}) {
  const { runId, conversationId, stageIndex, iteration, waiter, gate } = args;
  return buildPipelineGatePendingEvent({
    runId,
    gateKey: pipelineGateKey(runId, stageIndex, iteration),
    waiter,
    conversationId,
    timeoutMs: parseDurationMs(gate.timeout),
    onTimeout: gate.onTimeout,
  });
}

/**
 * Arguments and results are workflow history: ids, indexes, statuses and
 * closed kinds, never a pipeline's name, a stage's slug or a notice's text,
 * which each activity loads for itself (design/stage-workflow.md → Ids and
 * events).
 */
export interface PipelineGateActivities {
  /** Apply a resolution; `resolverRunId` is the resolving workflow's id. */
  resolvePipelineGate(args: ResolveGateArgs): Promise<ResolveGateOutcome>;
  /** Where the run stands after a resolution failed for good; fails a run its timeout left parked. */
  inspectFailedPipelineGate(args: InspectFailedResolutionArgs): Promise<FailedResolutionInspection>;
  /** Whether the run is still parked on the gate with this waiter: the waiter's check before it fires. */
  isPipelineGateParked(args: { runId: string; gateKey: string; waiter: number }): Promise<boolean>;
  /** Tell the run's conversation about its gate. */
  notifyPipelineGate(args: NotifyGateArgs): Promise<void>;
}

export interface PipelineGateActivityDeps extends ResolveGateDeps {
  runInTx: Transactor;
  runStore: ResolveGateDeps["runStore"] & Pick<PipelineRunStore, "failRun" | "getRun">;
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation" | "historyChanged">;
  /** Woken after a claim, whose `pipeline/gate.settled` is owed. */
  relay: Pick<OwedEventRelay, "wake">;
}

export function createPipelineGateActivities(
  deps: PipelineGateActivityDeps,
): PipelineGateActivities {
  return {
    resolvePipelineGate: async (args) => {
      const outcome = await resolveGate(deps, args);
      match(outcome)
        .with({ kind: P.union("advanced", "completed", "cancelled") }, () => {
          void deps.relay.wake();
        })
        .with({ kind: P.union("stale", "not_found") }, () => {})
        .exhaustive();
      return outcome;
    },
    inspectFailedPipelineGate: (args) => inspectFailedResolution(deps, args),
    isPipelineGateParked: (args) => isGateParked(deps, args),
    notifyPipelineGate: (args) => notifyGate(deps, args, activityKey()),
  };
}
