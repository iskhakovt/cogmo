/**
 * `report-stage-failure`'s run (design/stage-workflow.md → The lane report):
 * one per report of a `pipeline-stage-runner` job that failed outside its
 * exit, was terminated or was cancelled. It ends the job's stage as the job
 * would have, with the report's reason: a run nothing is opened on or whose
 * turn completed fails; a turn the job left held fails with the kind the
 * reason maps to, its run with it; a parked run, another job's turn and a run
 * elsewhere are left. A cancelled job asks for the same notice, which is sent once.
 * The ending is non-cancellable, and a cancel requested meanwhile ends the
 * report cancelled after it.
 */

import { log } from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import { reportFailKind } from "../handle-message/turn-report-kind.js";
import { cancelWins, endStage, type StageJob, type StageRunEnd } from "./end-stage.js";

/** How the run stands; `not_a_stage` for a report whose job no `pipeline/stage.due` started. */
export type ReportStageFailureResult = StageRunEnd | "not_a_stage";

export async function reportStageFailureWorkflow(
  event: FlowEventOf<"flow/function.failed">,
): Promise<ReportStageFailureResult> {
  const { functionId, jobId, reason, failure } = event.data;
  // `where` admits only the stage's reports, whose trigger is `pipeline/stage.due`.
  const due = match(event.data.event)
    .with({ name: "pipeline/stage.due" }, ({ data }) => data)
    .with({ name: P.not("pipeline/stage.due") }, () => null)
    .exhaustive();
  if (due === null) {
    log.error("stage report: the job's event is not a due stage", { functionId, jobId });
    return "not_a_stage";
  }
  const { runId, stageIndex, iteration, conversationId } = due;
  const job: StageJob = {
    cursor: { runId, stageIndex, iteration },
    conversationId,
    workflowId: jobId,
  };
  return cancelWins(job, () =>
    endStage(job, {
      failure: { reason: "stage_error", detail: `report_${reason}` },
      ownTurnKind: reportFailKind(reason, failure?.type ?? null),
      onStep: () => {},
    }),
  );
}
