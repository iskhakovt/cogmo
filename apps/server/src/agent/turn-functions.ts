/**
 * The chat turn on Temporal (design/turn-workflow.md): `route-wake` on every
 * `inbound/ready`, unlaned; `handle-message` on `turn/wake`, one turn at a
 * time per conversation on the conversation's turn lane; the lane report of a
 * `handle-message` job that failed outside its exit; `resume-paused-turn` on
 * `/repair`'s `turn/resume.requested`, unlaned; and the `turn-reconcile` and
 * `turn-retention` Schedules. Each names its workflow by type, so a
 * workflow lands in its own file and is exported from `temporal/workflows.ts`.
 */

import { match, P } from "ts-pattern";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";

/** The turn function's id, which prefixes every turn workflow's id (its execution key). */
const HANDLE_MESSAGE = "handle-message";

/**
 * One agent turn at a time per conversation: the lane every function that
 * runs a turn on the conversation shares, keyed by its conversation.
 */
export const conversationTurnLane = {
  scope: "conversation-turn",
  key: (data: { conversationId: string }) => data.conversationId,
  limit: 1,
};

/** One report at a time per conversation: the lane the reports of its turn lane's jobs share. */
export const TURN_REPORT_LANE = { scope: "turn-report", limit: 1 };

/** The six functions, registered with the worker's others at boot. */
export function turnFunctions(): RegisteredFunction[] {
  return [
    defineFunction({
      id: "route-wake",
      trigger: "inbound/ready",
      workflowType: "routeWakeWorkflow",
    }),
    defineFunction({
      id: HANDLE_MESSAGE,
      trigger: "turn/wake",
      workflowType: "turnWorkflow",
      concurrency: conversationTurnLane,
    }),
    defineFunction({
      id: "report-turn-failure",
      trigger: "flow/function.failed",
      workflowType: "reportTurnFailureWorkflow",
      // Only the turn's report: no other function's failure reaches this history.
      where: (data) => data.functionId === HANDLE_MESSAGE,
      // One report at a time per conversation; a report of a job whose event
      // names none queues alone.
      concurrency: {
        ...TURN_REPORT_LANE,
        key: (data) =>
          match(data.event)
            .with({ name: "turn/wake" }, ({ data: wake }) => wake.conversationId)
            .with({ name: P.not("turn/wake") }, () => data.jobId)
            .exhaustive(),
      },
    }),
    defineFunction({
      id: "resume-paused-turn",
      trigger: "turn/resume.requested",
      workflowType: "resumePausedTurnWorkflow",
    }),
    defineFunction({
      id: "turn-reconcile",
      workflowType: "turnReconcileWorkflow",
      cron: { schedule: "*/5 * * * *", paused: false },
    }),
    defineFunction({
      id: "turn-retention",
      workflowType: "turnRetentionWorkflow",
      cron: { schedule: "23 * * * *", paused: false },
    }),
  ];
}
