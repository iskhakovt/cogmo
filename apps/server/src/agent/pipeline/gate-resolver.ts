/**
 * What `pipeline-gate-resolver` does once a resolution has an outcome: the
 * next stage it emits and the kind of notice the run's conversation hears.
 * Pure, so its workflow bundles it (`gate-resolver.workflow.ts`).
 *
 * A stale outcome whose recorded claim is this resolution's own is a re-run
 * after the commit: it re-sends what the first attempt may have lost, while
 * the run still sits where its effect left it. Otherwise another resolution
 * won and sent its own follow-ups; this one stays silent, except to tell a
 * tap its decision didn't take.
 *
 * A resolution that failed for good is inspected under its own claim. Still
 * parked on its own waiter means nothing committed: a tap is told the gate
 * resolves on its timeout, and a timeout, with no waiter left, has failed the
 * run. Moved on, it sends the follow-ups the stale path would, so a failure
 * never stops a moving run.
 */

import { match } from "ts-pattern";
import type { DefinedEvent } from "../../inngest/durable.js";
import type { PipelineGateDecision, PipelineGateTimeoutDecision } from "../../inngest/events.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { GateNotice } from "./notify-gate.js";
import type { FailedResolutionInspection, ResolveGateOutcome } from "./resolve-gate.js";

type StaleOutcome = Extract<ResolveGateOutcome, { kind: "stale" }>;

/** A follow-up event, keyed: every workflow id it reaches derives from its id. */
export type GateFollowUpEvent = DefinedEvent & { id: string };

/** What a resolution sends once its outcome is known. */
export interface GateFollowUps {
  events: GateFollowUpEvent[];
  notice: GateNotice | null;
}

function isTimeout(decision: PipelineGateDecision): decision is PipelineGateTimeoutDecision {
  return decision === "timeout_proceed" || decision === "timeout_abort";
}

/** The waiter whose timeout `resolution` is; null for a tap. */
export function timeoutWaiterOf(
  resolution: FlowEventOf<"pipeline/gate.resolved">["data"],
): number | null {
  return "waiter" in resolution ? resolution.waiter : null;
}

function isApproval(decision: PipelineGateDecision): boolean {
  return decision === "approved" || decision === "timeout_proceed";
}

/** The run's cursor is on the resolution's gate stage and iteration. */
function atGate(outcome: StaleOutcome): boolean {
  return (
    outcome.stageIndex === outcome.gateStageIndex && outcome.iteration === outcome.gateIteration
  );
}

/**
 * Whether a stale resolution's decision already stands in the run: an
 * approval finds the run past the gate, a cancellation finds it cancelled at
 * this gate.
 */
function decisionReflected(decision: PipelineGateDecision, outcome: StaleOutcome): boolean {
  return isApproval(decision)
    ? outcome.pastGate
    : outcome.status === "cancelled" && atGate(outcome);
}

/**
 * The outcome this resolution produced, if the run still sits exactly where
 * it left it — cancelled or completed at the gate, or on the next stage at
 * the gate's iteration. Null once the run has moved on, or when the run's
 * claim isn't this resolution's: a notice or re-send then would describe
 * something this resolution didn't do.
 */
function effectInPlace(
  decision: PipelineGateDecision,
  outcome: StaleOutcome,
): ResolveGateOutcome | null {
  if (!outcome.appliedByThis) return null;
  if (!isApproval(decision)) {
    return decisionReflected(decision, outcome) ? { kind: "cancelled" } : null;
  }
  if (outcome.nextStageIndex === null) {
    return outcome.status === "completed" && atGate(outcome) ? { kind: "completed" } : null;
  }
  const atNextStage =
    outcome.stageIndex === outcome.nextStageIndex &&
    outcome.iteration === outcome.gateIteration &&
    (outcome.status === "running" || outcome.status === "waiting_gate");
  return atNextStage
    ? { kind: "advanced", stageIndex: outcome.stageIndex, iteration: outcome.iteration }
    : null;
}

/**
 * What the run's conversation hears about a resolution, or null. A tapped
 * approval that advances says nothing: the tap already rewrote the keyboard
 * message, and the next stage's own output follows.
 */
export function gateNotice(
  decision: PipelineGateDecision,
  outcome: ResolveGateOutcome,
): GateNotice | null {
  const timedOut = isTimeout(decision);
  return match(outcome)
    .returnType<GateNotice | null>()
    .with({ kind: "advanced" }, () => (timedOut ? { kind: "timeout_proceeding" } : null))
    .with({ kind: "completed" }, { kind: "cancelled" }, ({ kind }) => ({ kind, timedOut }))
    .with({ kind: "stale" }, (o) => {
      if (o.appliedByThis) {
        const effect = effectInPlace(decision, o);
        return effect === null ? null : gateNotice(decision, effect);
      }
      if (timedOut || decisionReflected(decision, o)) return null;
      return { kind: o.status === "failed" ? "run_stopped" : "too_late" };
    })
    .with({ kind: "not_found" }, () => null)
    .exhaustive();
}

/**
 * Send the next stage when this resolution advanced the run (or, as its own
 * re-run or its failure's inspection, finds it still `running` there), and the
 * notice. The next stage is keyed on the run cursor, the id
 * `buildPipelineStageDueEvent` gives it.
 */
export function gateFollowUps(
  event: FlowEventOf<"pipeline/gate.resolved">,
  outcome: ResolveGateOutcome,
): GateFollowUps {
  const { runId, conversationId, decision } = event.data;
  const due =
    outcome.kind !== "stale"
      ? outcome
      : outcome.status === "running"
        ? effectInPlace(decision, outcome)
        : null;
  const events: GateFollowUpEvent[] =
    due?.kind === "advanced"
      ? [
          {
            name: "pipeline/stage.due",
            id: `pipeline-stage-due-${runId}-${due.stageIndex}-${due.iteration}`,
            data: {
              runId,
              stageIndex: due.stageIndex,
              iteration: due.iteration,
              conversationId,
            },
          },
        ]
      : [];
  return { events, notice: gateNotice(decision, outcome) };
}

/** The follow-ups of a resolution that failed for good, from where its inspection found the run. */
export function failedResolutionFollowUps(
  event: FlowEventOf<"pipeline/gate.resolved">,
  inspection: FailedResolutionInspection,
): GateFollowUps {
  return match(inspection)
    .returnType<GateFollowUps>()
    .with({ kind: "parked" }, () => ({ events: [], notice: { kind: "tap_failed" } }))
    .with({ kind: "failed" }, () => ({ events: [], notice: { kind: "timeout_failed" } }))
    .with({ kind: "stale" }, { kind: "not_found" }, (outcome) => gateFollowUps(event, outcome))
    .exhaustive();
}
