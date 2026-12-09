/**
 * What `pipeline-gate-resolver` does once a resolution has an outcome: the
 * events it emits and the notice the run's conversation hears. Pure, so its
 * workflow bundles it (`gate-resolver.workflow.ts`).
 *
 * A stale outcome whose recorded claim is this resolution's own is a re-run
 * after the commit: it re-sends what the first attempt may have lost, while
 * the run still sits where its effect left it. Otherwise another resolution
 * won and sent its own follow-ups; this one stays silent, except to tell a
 * tap its decision didn't take.
 *
 * A resolution that failed for good is inspected under its own claim. Still
 * parked means nothing committed: a tap is told the gate resolves on its
 * timeout, and a timeout, with no waiter left, has failed the run. Moved on,
 * it sends the follow-ups the stale path would, so a failure never stops a
 * moving run.
 */

import { match } from "ts-pattern";
import type { DefinedEvent } from "../../inngest/durable.js";
import type { PipelineGateDecision } from "../../inngest/events.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { FailedResolutionInspection, ResolveGateOutcome } from "./resolve-gate.js";

const TOO_LATE =
  "⌛ That decision arrived after the checkpoint had already been resolved, so it was not applied.";
const RUN_STOPPED = "⌛ That decision wasn't applied: the pipeline run has already stopped.";
const TAP_FAILED =
  "⚠️ Your decision at this checkpoint couldn't be applied. The checkpoint is still open and will resolve on its timeout.";
const TIMEOUT_FAILED =
  "❌ A pipeline checkpoint's timeout couldn't be applied, so the run has stopped.";

type StaleOutcome = Extract<ResolveGateOutcome, { kind: "stale" }>;

/** A follow-up event, keyed: every workflow id it reaches derives from its id. */
export type GateFollowUpEvent = DefinedEvent & { id: string };

/** What a resolution sends once its outcome is known. */
export interface GateFollowUps {
  events: GateFollowUpEvent[];
  notice: string | null;
}

export function isTap(decision: PipelineGateDecision): boolean {
  return decision === "approved" || decision === "cancelled";
}

function isApproval(decision: PipelineGateDecision): boolean {
  return decision === "approved" || decision === "timeout_proceed";
}

/** The run's cursor is on the resolution's gate stage and iteration. */
function atGate(outcome: StaleOutcome): boolean {
  return outcome.currentStage === outcome.gateStage && outcome.iteration === outcome.gateIteration;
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
  const base = { conversationId: outcome.conversationId, pipelineName: outcome.pipelineName };
  if (!isApproval(decision)) {
    return decisionReflected(decision, outcome) ? { kind: "cancelled", ...base } : null;
  }
  if (outcome.nextStage === null) {
    return outcome.status === "completed" && atGate(outcome)
      ? { kind: "completed", ...base }
      : null;
  }
  const atNextStage =
    outcome.currentStage === outcome.nextStage &&
    outcome.iteration === outcome.gateIteration &&
    (outcome.status === "running" || outcome.status === "waiting_gate");
  return atNextStage
    ? { kind: "advanced", ...base, nextStage: outcome.nextStage, iteration: outcome.iteration }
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
): string | null {
  const timedOut = !isTap(decision);
  return match(outcome)
    .with({ kind: "advanced" }, (o) =>
      timedOut
        ? `⏱ Checkpoint timed out — pipeline "${o.pipelineName}" is proceeding to "${o.nextStage}".`
        : null,
    )
    .with({ kind: "completed" }, (o) =>
      timedOut
        ? `⏱ Checkpoint timed out — pipeline "${o.pipelineName}" completed.`
        : `✅ Pipeline "${o.pipelineName}" completed.`,
    )
    .with({ kind: "cancelled" }, (o) =>
      timedOut
        ? `⏱ Checkpoint timed out — pipeline "${o.pipelineName}" was cancelled.`
        : `❌ Pipeline "${o.pipelineName}" cancelled.`,
    )
    .with({ kind: "stale" }, (o) => {
      if (o.appliedByThis) {
        const effect = effectInPlace(decision, o);
        return effect === null ? null : gateNotice(decision, effect);
      }
      if (timedOut || decisionReflected(decision, o)) return null;
      return o.status === "failed" ? RUN_STOPPED : TOO_LATE;
    })
    .with({ kind: "not_found" }, () => null)
    .exhaustive();
}

/**
 * Settle the gate's waiter, send the next stage when this resolution advanced
 * the run (or, as its own re-run, finds it still `running` there), and the
 * notice. `pipeline/gate.settled` is keyed on the resolution's event; the next
 * stage on the run cursor, the id `buildPipelineStageDueEvent` gives it.
 */
export function gateFollowUps(
  event: FlowEventOf<"pipeline/gate.resolved">,
  outcome: ResolveGateOutcome,
): GateFollowUps {
  const { runId, gateKey, conversationId, decision } = event.data;
  const settled: GateFollowUpEvent[] =
    outcome.kind === "not_found"
      ? []
      : [
          {
            name: "pipeline/gate.settled",
            id: `${event.id}:pipeline-gate-resolver:emit-gate-settled`,
            data: { runId, gateKey },
          },
        ];
  const due =
    outcome.kind !== "stale"
      ? outcome
      : outcome.status === "running"
        ? effectInPlace(decision, outcome)
        : null;
  const nextStage: GateFollowUpEvent[] =
    due?.kind === "advanced"
      ? [
          {
            name: "pipeline/stage.due",
            id: `pipeline-stage-due-${runId}-${due.nextStage}-${due.iteration}`,
            data: { runId, conversationId, stageId: due.nextStage, iteration: due.iteration },
          },
        ]
      : [];
  return { events: [...settled, ...nextStage], notice: gateNotice(decision, outcome) };
}

/** The follow-ups of a resolution that failed for good, from where its inspection found the run. */
export function failedResolutionFollowUps(
  event: FlowEventOf<"pipeline/gate.resolved">,
  inspection: FailedResolutionInspection,
): GateFollowUps {
  return match(inspection)
    .with({ kind: "parked" }, () => ({ events: [], notice: TAP_FAILED }))
    .with({ kind: "failed" }, () => ({ events: [], notice: TIMEOUT_FAILED }))
    .with({ kind: "stale" }, { kind: "not_found" }, (outcome) => gateFollowUps(event, outcome))
    .exhaustive();
}
