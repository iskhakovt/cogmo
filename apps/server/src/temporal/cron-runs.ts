/**
 * The read behind the `crons:heartbeat` liveness entries (design/liveness.md →
 * Cron heartbeats): each cron function's Schedule, and when its last completed
 * run started, from the visibility store.
 */

import {
  type Connection,
  type ScheduleClient,
  ScheduleNotFoundError,
  type WorkflowClient,
} from "@temporalio/client";
import type { CronObservation, CronObservations, DeclaredCron } from "../liveness/cron-check.js";
import type { FunctionRegistry, RegisteredFunction } from "./flow/define.js";
import { cronTickRunPrefix } from "./flow/dispatcher.js";
import { scheduleIdOf } from "./flow/schedules.js";

/** What the read needs of the Temporal connection. */
export interface CronRunsConnection {
  connection: Pick<Connection, "withDeadline">;
  client: {
    schedule: Pick<ScheduleClient, "getHandle">;
    workflow: Pick<WorkflowClient, "list">;
  };
}

/** A registered function with an unpaused cron. */
export interface ScheduledFunction extends DeclaredCron {
  readonly trigger: RegisteredFunction["trigger"];
}

/** The registry's functions whose Schedule should be firing. */
export function scheduledFunctions({ functions }: FunctionRegistry): ScheduledFunction[] {
  return functions.flatMap(({ id, trigger, cron }) =>
    cron === null || cron.paused ? [] : [{ functionId: id, trigger, schedule: cron.schedule }],
  );
}

/**
 * The function's completed cron runs. A cron alone is started by its Schedule;
 * with a trigger, the Schedule's own workflow only enqueues the tick, and the
 * run is the lane's job, told from a triggered one by its id.
 */
function completedRuns({ functionId, trigger }: ScheduledFunction): string {
  const runs =
    trigger === null
      ? `TemporalScheduledById = "${scheduleIdOf(functionId)}"`
      : `WorkflowId STARTS_WITH "${cronTickRunPrefix(functionId)}"`;
  return `${runs} AND ExecutionStatus = "Completed"`;
}

async function observe(
  { client }: CronRunsConnection,
  fn: ScheduledFunction,
): Promise<CronObservation> {
  const describeSchedule = async (): Promise<CronObservation["schedule"]> => {
    try {
      const { state, info } = await client.schedule
        .getHandle(scheduleIdOf(fn.functionId))
        .describe();
      return { kind: state.paused ? "paused" : "active", createdAt: info.createdAt };
    } catch (error) {
      if (error instanceof ScheduleNotFoundError) return { kind: "missing" };
      throw error;
    }
  };
  const lastCompleted = async (): Promise<Date | null> => {
    // The server lists closed runs newest close first, and a cron's runs never overlap.
    for await (const run of client.workflow.list({ query: completedRuns(fn), pageSize: 1 })) {
      return run.startTime;
    }
    return null;
  };
  const [schedule, lastCompletedStart] = await Promise.all([describeSchedule(), lastCompleted()]);
  return { schedule, lastCompletedStart };
}

/**
 * Read every function, one after another, under one deadline `deadlineMs` from
 * the call. Rejects when a request fails.
 */
export async function readCronRuns(
  temporal: CronRunsConnection,
  functions: ReadonlyArray<ScheduledFunction>,
  deadlineMs: number,
): Promise<CronObservations> {
  return temporal.connection.withDeadline(Date.now() + deadlineMs, async () => {
    const observations = new Map<string, CronObservation>();
    for (const fn of functions) observations.set(fn.functionId, await observe(temporal, fn));
    return observations;
  });
}
