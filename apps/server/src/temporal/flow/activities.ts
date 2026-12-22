/**
 * The flow layer's activities: how a workflow emits, how a window or a cron
 * tick hands a run on, and how a lane reports a failed job or raises an
 * alarm. A contract error, an event without an id or with data its schema
 * rejects, is non-retryable.
 */

import { ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { match } from "ts-pattern";
import type { DefinedEvent, EventPublisher } from "../../inngest/durable.js";
import { flowLaneAlarms } from "../../metrics.js";
import { type ActivityOutcome, resultActivity } from "../activity.js";
import type { DispatchError, Dispatcher } from "./dispatcher.js";
import type { FlowEvent, FunctionFailedData, LaneAlarm } from "./types.js";

/** A domain event a workflow emits: keyed, since every workflow id it reaches derives from its id. */
type EmittedEvent = DefinedEvent & { id: string };

export interface FlowActivities {
  /** Publish to both engines, as any module does, so an Inngest-only consumer still hears it. */
  emit(events: EmittedEvent[]): Promise<ActivityOutcome<void, never>>;
  /** `runKey`, from an orderless window, names the run in place of the event's id. */
  startRun(args: {
    functionId: string;
    event: FlowEvent;
    runKey?: string;
  }): Promise<ActivityOutcome<void, never>>;
  reportFailure(report: FunctionFailedData): Promise<ActivityOutcome<void, never>>;
  laneAlarm(alarm: LaneAlarm): Promise<void>;
}

export interface FlowActivityDeps {
  /** What every module emits through. */
  publisher: EventPublisher;
  dispatcher: Dispatcher;
  logger: Logger;
}

/**
 * A contract error as workflow history holds it: its kind and the event or
 * function it names. A schema's issues can quote the data they reject, so
 * neither history nor the log holds them.
 */
type ContractError =
  | { kind: "missing_id"; event: string }
  | { kind: "invalid_event"; event: string }
  | { kind: "unknown_function"; functionId: string };

function forHistory(
  logger: Logger,
  result: Result<void, DispatchError>,
): Result<void, ContractError> {
  return result.mapErr((error) => {
    const contract = match(error)
      .with({ kind: "invalid_event" }, ({ kind, event }): ContractError => ({ kind, event }))
      .with({ kind: "missing_id" }, { kind: "unknown_function" }, (named) => named)
      .exhaustive();
    logger.warn({ contract }, "flow: contract error");
    return contract;
  });
}

const CONTRACT_ERRORS = {
  missing_id: "non_retryable",
  invalid_event: "non_retryable",
  unknown_function: "non_retryable",
} as const;

/**
 * A failure report's event id: `failed:<jobId>@<childRunId>`, naming the
 * execution it reports, or `failed:<jobId>` for a child that never started.
 */
function failureReportId(report: FunctionFailedData): string {
  const execution =
    report.childRunId === undefined ? report.jobId : `${report.jobId}@${report.childRunId}`;
  return `failed:${execution}`;
}

export function createFlowActivities(deps: FlowActivityDeps): FlowActivities {
  const { publisher, dispatcher, logger } = deps;
  return {
    emit: resultActivity(async (events: EmittedEvent[]) => {
      // Checked here so a contract error reaches the workflow typed, not as the publisher's throw.
      const checked = forHistory(logger, await dispatcher.check(events));
      if (checked.isErr()) return checked;
      await publisher.send(events);
      return ok(undefined);
    }, CONTRACT_ERRORS),
    startRun: resultActivity(
      async ({
        functionId,
        event,
        runKey,
      }: {
        functionId: string;
        event: FlowEvent;
        runKey?: string;
      }) => forHistory(logger, await dispatcher.startRun(functionId, event, runKey)),
      CONTRACT_ERRORS,
    ),
    reportFailure: resultActivity(
      async (report: FunctionFailedData) =>
        forHistory(
          logger,
          await dispatcher.emit([
            { name: "flow/function.failed", id: failureReportId(report), data: report },
          ]),
        ),
      CONTRACT_ERRORS,
    ),
    laneAlarm: async (alarm) => {
      logger.error(alarm, "lane alarm");
      flowLaneAlarms.add(1, { kind: alarm.kind });
    },
  };
}
