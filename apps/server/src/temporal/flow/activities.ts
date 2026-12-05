/**
 * The flow layer's activities: how a workflow emits, how a window or a cron
 * tick hands a run on, and how a lane reports a failed job or raises an
 * alarm. A dispatcher contract error is non-retryable.
 */

import type { Logger } from "pino";
import { flowLaneAlarms } from "../../metrics.js";
import { type ActivityOutcome, resultActivity } from "../activity.js";
import type { Dispatcher } from "./dispatcher.js";
import type { FlowEvent, FunctionFailedData, LaneAlarm } from "./types.js";

export interface FlowActivities {
  emit(events: FlowEvent[]): Promise<ActivityOutcome<void, never>>;
  startRun(args: { functionId: string; event: FlowEvent }): Promise<ActivityOutcome<void, never>>;
  reportFailure(report: FunctionFailedData): Promise<ActivityOutcome<void, never>>;
  laneAlarm(alarm: LaneAlarm): Promise<void>;
}

const CONTRACT_ERRORS = {
  missing_id: "non_retryable",
  invalid_event: "non_retryable",
  unknown_function: "non_retryable",
} as const;

export function createFlowActivities(dispatcher: Dispatcher, logger: Logger): FlowActivities {
  return {
    emit: resultActivity((events: FlowEvent[]) => dispatcher.emit(events), CONTRACT_ERRORS),
    startRun: resultActivity(
      ({ functionId, event }: { functionId: string; event: FlowEvent }) =>
        dispatcher.startRun(functionId, event),
      CONTRACT_ERRORS,
    ),
    reportFailure: resultActivity(
      (report: FunctionFailedData) =>
        dispatcher.emit([
          { name: "flow/function.failed", id: `failed:${report.jobId}`, data: report },
        ]),
      CONTRACT_ERRORS,
    ),
    laneAlarm: async (alarm) => {
      logger.error(alarm, "lane alarm");
      flowLaneAlarms.add(1, { kind: alarm.kind });
    },
  };
}
