/**
 * Apply one gate resolution to a run parked at `waiting_gate`. Its first write
 * is a conditional `waiting_gate → running` flip under a row lock, so a tap
 * and a timeout racing for one gate produce exactly one winner. The flip
 * records the claim (gate key + resolving workflow) and shares a transaction
 * with the resulting advance, completion or cancellation, and with the owed
 * events: the `pipeline/gate.settled` that cancels the waiter it found, and an
 * advance's `pipeline/stage.due`.
 *
 * A resolution for any gate but the one the run is parked on is stale, and so
 * is a timeout from any waiter but the run's current one. A stale outcome
 * reports where the run is and whether its recorded claim is this
 * resolution's, which is what the resolver rebuilds its lost notice from.
 * `inspectFailedResolution` reads the same for a resolution that failed,
 * failing a run its timeout left parked in the same transaction.
 *
 * Every outcome is workflow history: a stage is named by its index, and no
 * outcome carries a name or a conversation's text.
 */

import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import {
  buildPipelineGateSettledEvent,
  buildPipelineStageDueEvent,
  type PipelineGateDecision,
  parsePipelineGateKey,
  pipelineGateKey,
} from "../../temporal/events.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { oweFreshEvent } from "./owe-event.js";
import {
  type PipelineRunRow,
  type PipelineRunStatus,
  type PipelineRunStore,
  type PipelineRunWithDefinition,
  parkedGateWaiter,
} from "./store/index.js";

export interface ResolveGateDeps {
  runInTx: Transactor;
  runStore: Pick<
    PipelineRunStore,
    "getRunWithDefinition" | "claimGate" | "advanceStage" | "completeRun" | "cancelRunIfActive"
  >;
  owedEvents: Pick<OwedEventStore, "record">;
}

/** Who is asking about a gate: the gate key and the resolving workflow. */
interface GateClaimArgs {
  runId: string;
  gateKey: string;
  /** The workflow applying this resolution — its id, stable across its activity's retries. */
  resolverRunId: string;
}

export interface ResolveGateArgs extends GateClaimArgs {
  decision: PipelineGateDecision;
  /** The waiter whose timeout this is; null for a tap, which applies whatever the waiter. */
  waiter: number | null;
}

export interface InspectFailedResolutionArgs extends GateClaimArgs {
  /**
   * The timeout that failed: its waiter, and the failure's type, recorded on
   * a run left parked. Null for a tap, which never fails its run.
   */
  timeout: { waiter: number; failureType: string | null } | null;
}

/** Plain JSON — an activity result, recorded in the resolving workflow's history. */
export type ResolveGateOutcome =
  | { kind: "advanced"; stageIndex: number; iteration: number }
  | { kind: "completed" }
  | { kind: "cancelled" }
  | {
      kind: "stale";
      status: PipelineRunStatus;
      stageIndex: number;
      iteration: number;
      /** The stage and iteration the resolution's gate key names. */
      gateStageIndex: number;
      gateIteration: number;
      /** The stage after that gate, or null when the gate is the last stage. */
      nextStageIndex: number | null;
      /**
       * The run's cursor has moved forward past the gate — onto a later stage
       * (whatever became of the run there), or completed at it.
       */
      pastGate: boolean;
      /** The run's recorded gate claim is this resolution's — same gate, same resolver run. */
      appliedByThis: boolean;
    }
  | { kind: "not_found" };

type StaleOutcome = Extract<ResolveGateOutcome, { kind: "stale" }>;

/** Where a run stands after a resolution failed for good, as read by {@link inspectFailedResolution}. */
export type FailedResolutionInspection =
  { kind: "parked" } | { kind: "failed" } | StaleOutcome | { kind: "not_found" };

function staleOutcome(
  run: PipelineRunRow,
  definition: PipelineRunWithDefinition["definition"],
  args: GateClaimArgs,
): StaleOutcome {
  const gate = parsePipelineGateKey(args.gateKey);
  const next = gate.stageIndex + 1;
  return {
    kind: "stale",
    status: run.status,
    stageIndex: run.stageIndex,
    iteration: run.iteration,
    gateStageIndex: gate.stageIndex,
    gateIteration: gate.iteration,
    nextStageIndex: next < definition.compiled.stages.length ? next : null,
    // Judged by the cursor, not the status: a run that failed or was cancelled
    // on a later stage still had this gate's approval applied.
    pastGate:
      run.iteration === gate.iteration &&
      (run.status === "completed"
        ? run.stageIndex >= gate.stageIndex
        : run.stageIndex > gate.stageIndex),
    appliedByThis:
      run.gateResolution?.gateKey === args.gateKey &&
      run.gateResolution.resolverRunId === args.resolverRunId,
  };
}

function atGate(run: PipelineRunRow, gateKey: string): boolean {
  return pipelineGateKey(run.id, run.stageIndex, run.iteration) === gateKey;
}

/**
 * Read where the run stands relative to a failed resolution's gate. A run
 * still parked there on the failed timeout's own waiter is failed, in the same
 * transaction as the check: a resolution that claims the gate concurrently, or
 * a resume that moves it to another waiter, then forces a serialization retry
 * instead of losing its run. A run that moved on, or is parked on another
 * waiter, reports the stale outcome, including whether the recorded claim is
 * `resolverRunId`'s.
 */
export async function inspectFailedResolution(
  deps: Pick<ResolveGateDeps, "runInTx"> & {
    runStore: Pick<PipelineRunStore, "getRunWithDefinition" | "failRun">;
  },
  args: InspectFailedResolutionArgs,
): Promise<FailedResolutionInspection> {
  return deps.runInTx(async (tx): Promise<FailedResolutionInspection> => {
    const loaded = await deps.runStore.getRunWithDefinition(tx, args.runId);
    if (!loaded) return { kind: "not_found" };
    const { run, definition } = loaded;
    const stale = () => staleOutcome(run, definition, args);
    if (!atGate(run, args.gateKey)) return stale();
    const { timeout } = args;
    if (run.status !== "waiting_gate") {
      // This check's own failure, committed by an earlier attempt of the
      // activity whose result was lost: report it, so the notice still goes
      // out. Recognised by the reason, the cursor and the waiter, which the
      // failure leaves on the row — never by the detail's wording.
      const failedByThis =
        timeout !== null &&
        run.status === "failed" &&
        run.failureReason === "gate_resolution_error" &&
        run.stageCheckpoint?.kind === "gate" &&
        run.stageCheckpoint.waiter === timeout.waiter;
      return failedByThis ? { kind: "failed" } : stale();
    }
    if (timeout === null) return { kind: "parked" };
    if (parkedGateWaiter(run) !== timeout.waiter) return stale();
    const failed = await deps.runStore.failRun(tx, run.id, {
      reason: "gate_resolution_error",
      detail: timeout.failureType,
    });
    if (failed.kind !== "failed") {
      throw new Error(`run ${run.id} read as parked but could not be failed (${failed.kind})`);
    }
    return { kind: "failed" };
  });
}

export async function resolveGate(
  deps: ResolveGateDeps,
  args: ResolveGateArgs,
): Promise<ResolveGateOutcome> {
  return deps.runInTx(async (tx): Promise<ResolveGateOutcome> => {
    const loaded = await deps.runStore.getRunWithDefinition(tx, args.runId);
    if (!loaded) return { kind: "not_found" };
    const { run, definition } = loaded;
    // Read before the claim, which clears it.
    const waiter = parkedGateWaiter(run);
    if (
      waiter === null ||
      !atGate(run, args.gateKey) ||
      (args.waiter !== null && args.waiter !== waiter)
    ) {
      return staleOutcome(run, definition, args);
    }

    const claimed = await deps.runStore.claimGate(tx, run.id, {
      gateKey: args.gateKey,
      resolverRunId: args.resolverRunId,
    });
    // The claim locks the row this transaction's snapshot read as parked: a
    // transition committed in between raises a serialization failure.
    if (claimed.kind !== "transitioned") {
      throw new Error(`run ${run.id} read as parked but could not be claimed (${claimed.kind})`);
    }
    await oweFreshEvent(
      deps.owedEvents,
      tx,
      buildPipelineGateSettledEvent({ gateKey: args.gateKey, waiter }),
    );

    const cancelReason = match(args.decision)
      .with("cancelled", () => "cancelled_by_user" as const)
      .with("timeout_abort", () => "gate_timeout" as const)
      .with(P.union("approved", "timeout_proceed"), () => null)
      .exhaustive();
    if (cancelReason !== null) {
      await deps.runStore.cancelRunIfActive(tx, run.id, { reason: cancelReason, detail: null });
      return { kind: "cancelled" };
    }

    const from = { id: run.currentStage, index: run.stageIndex };
    const next = definition.compiled.stages[run.stageIndex + 1];
    if (next === undefined) {
      await deps.runStore.completeRun(tx, { runId: run.id, from, output: null });
      return { kind: "completed" };
    }
    const to = { id: next.id, index: run.stageIndex + 1 };
    await deps.runStore.advanceStage(tx, { runId: run.id, from, output: null, to });
    const at = { stageIndex: to.index, iteration: run.iteration };
    await oweFreshEvent(
      deps.owedEvents,
      tx,
      buildPipelineStageDueEvent({ runId: run.id, conversationId: run.conversationId, ...at }),
    );
    return { kind: "advanced", ...at };
  });
}
