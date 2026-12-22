/**
 * A pipeline stage on Temporal (design/stage-workflow.md): the stage's job on
 * `pipeline/stage.due`, in the lane its conversation's chat turns run on, and
 * the lane report of a job that failed outside its exit.
 */

import { match, P } from "ts-pattern";
import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";
import { conversationTurnLane, TURN_REPORT_LANE } from "../turn-functions.js";

/** The stage function's id, which prefixes every stage job's id (its turn's execution key). */
const PIPELINE_STAGE_RUNNER = "pipeline-stage-runner";

export function pipelineStageFunctions(): RegisteredFunction[] {
  return [
    defineFunction({
      id: PIPELINE_STAGE_RUNNER,
      trigger: "pipeline/stage.due",
      workflowType: "pipelineStageWorkflow",
      concurrency: conversationTurnLane,
    }),
    defineFunction({
      id: "report-stage-failure",
      trigger: "flow/function.failed",
      workflowType: "reportStageFailureWorkflow",
      where: (data) => data.functionId === PIPELINE_STAGE_RUNNER,
      // One report at a time per conversation, a chat turn's included; a
      // report of a job whose event names none queues alone.
      concurrency: {
        ...TURN_REPORT_LANE,
        key: (data) =>
          match(data.event)
            .with({ name: "pipeline/stage.due" }, ({ data: due }) => due.conversationId)
            .with({ name: P.not("pipeline/stage.due") }, () => data.jobId)
            .exhaustive(),
      },
    }),
  ];
}
