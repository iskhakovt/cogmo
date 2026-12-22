/**
 * The read behind the `crons:heartbeat` liveness entries (design/liveness.md →
 * Cron heartbeats): each cron function's Schedule, and when a run of it last
 * completed, from the visibility store.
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
  readonly workflowType: string;
}

/** The registry's functions whose Schedule should be firing. */
export function scheduledFunctions({ functions }: FunctionRegistry): ScheduledFunction[] {
  return functions.flatMap(({ id, trigger, workflowType, cron }) =>
    cron === null || cron.paused
      ? []
      : [{ functionId: id, trigger, workflowType, schedule: cron.schedule }],
  );
}

/**
 * The function's completed cron runs. A cron alone is started by its Schedule;
 * with a trigger, the Schedule's own workflow only enqueues the tick, and the
 * run is the lane's job, told from a triggered one by its id. The type is
 * checked so that a Schedule edited to run another workflow doesn't count.
 */
function completedRuns({ functionId, trigger, workflowType }: ScheduledFunction): string {
  const runs =
    trigger === null
      ? `TemporalScheduledById = "${scheduleIdOf(functionId)}"`
      : `WorkflowId STARTS_WITH "${cronTickRunPrefix(functionId)}"`;
  return `${runs} AND WorkflowType = "${workflowType}" AND ExecutionStatus = "Completed"`;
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
      if (run.closeTime === undefined) throw new Error(`${run.workflowId} completed with no time`);
      return run.closeTime;
    }
    return null;
  };
  const [schedule, lastCompletedAt] = await Promise.all([describeSchedule(), lastCompleted()]);
  return { schedule, lastCompletedAt };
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
