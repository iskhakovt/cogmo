/**
 * The flow layer's activities: how a workflow emits, how a window or a cron
 * tick hands a run on, and how a lane reports a failed job or raises an
 * alarm. A contract error, an event without an id or with data its schema
 * rejects, is non-retryable.
 */

import { ok } from "neverthrow";
import type { Logger } from "pino";
import type { DefinedEvent, EventPublisher } from "../../inngest/durable.js";
import { flowLaneAlarms } from "../../metrics.js";
import { type ActivityOutcome, resultActivity } from "../activity.js";
import type { Dispatcher } from "./dispatcher.js";
import type { FlowEvent, FunctionFailedData, LaneAlarm } from "./types.js";

/** A domain event a workflow emits: keyed, since every workflow id it reaches derives from its id. */
type EmittedEvent = DefinedEvent & { id: string };

export interface FlowActivities {
  /** Publish to both engines, as any module does, so an Inngest-only consumer still hears it. */
  emit(events: EmittedEvent[]): Promise<ActivityOutcome<void, never>>;
  startRun(args: { functionId: string; event: FlowEvent }): Promise<ActivityOutcome<void, never>>;
  reportFailure(report: FunctionFailedData): Promise<ActivityOutcome<void, never>>;
  laneAlarm(alarm: LaneAlarm): Promise<void>;
}

export interface FlowActivityDeps {
  /** What every module emits through. */
  publisher: EventPublisher;
  dispatcher: Dispatcher;
  logger: Logger;
}

const CONTRACT_ERRORS = {
  missing_id: "non_retryable",
  invalid_event: "non_retryable",
  unknown_function: "non_retryable",
} as const;

export function createFlowActivities(deps: FlowActivityDeps): FlowActivities {
  const { publisher, dispatcher, logger } = deps;
  return {
    emit: resultActivity(async (events: EmittedEvent[]) => {
      // Checked here so a contract error reaches the workflow typed, not as the publisher's throw.
      const checked = await dispatcher.check(events);
      if (checked.isErr()) return checked;
      await publisher.send(events);
      return ok(undefined);
    }, CONTRACT_ERRORS),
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
