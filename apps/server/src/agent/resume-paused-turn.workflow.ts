/**
 * One run of `resume-paused-turn` (design/turn-workflow.md → Pauses): a
 * `turn/resume.requested` sent to the paused turn's workflow by the
 * `resumePausedTurn` activity, its verdict logged by ids and kinds. Out of
 * attempts the resume is dropped, logged with the failure's kind, and the
 * pause timer resumes the turn at its next wake. The run's id is the
 * dispatcher's over the event id, one per pause.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import { readActivityFailure } from "../temporal/activity-failure.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import { RESUME_PAUSED_TURN_OPTIONS } from "./handle-message/activity-options.js";
import type {
  ResumePausedTurnActivities,
  ResumePausedTurnVerdict,
} from "./handle-message/turn-activities.js";
import { TurnControlUnreachableSchema } from "./handle-message/turn-control.js";

const { resumePausedTurn } = proxyActivities<ResumePausedTurnActivities>(
  RESUME_PAUSED_TURN_OPTIONS,
);

/** The workflow's verdict, or `dropped` when the activity ran out of attempts. */
export type ResumePausedTurnResult = ResumePausedTurnVerdict | { kind: "dropped" };

export async function resumePausedTurnWorkflow(
  event: FlowEventOf<"turn/resume.requested">,
): Promise<ResumePausedTurnResult> {
  const { conversationId, turnId, generation } = event.data;
  const ids = { requestId: event.id, conversationId, turnId, generation };
  let verdict: ResumePausedTurnVerdict;
  try {
    const outcome = await resumePausedTurn(ids);
    verdict = outcome.ok ? outcome.value : outcome.error;
  } catch (error) {
    const failure = readActivityFailure(error, TurnControlUnreachableSchema);
    log.warn("resume-paused-turn: out of attempts, the resume is dropped", {
      ...ids,
      failure: failure.kind,
    });
    return { kind: "dropped" };
  }
  const detail = match(verdict)
    .returnType<{ by?: string; reason?: string }>()
    .with({ kind: "superseded" }, ({ by }) => ({ by }))
    .with({ kind: "rejected" }, ({ reason }) => ({ reason }))
    .with({ kind: "resumed" }, { kind: "not_running" }, () => ({}))
    .exhaustive();
  log.info("resume-paused-turn: sent", { ...ids, outcome: verdict.kind, ...detail });
  return verdict;
}
