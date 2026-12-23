/**
 * Boot's reconcile of Temporal Schedules with the registry's `cron`
 * functions: create the missing, update the changed, delete those no
 * function declares. The declared cron rides in the action's args, which the
 * server returns as given; it doesn't return a spec's cron strings.
 */

import {
  type ScheduleClient,
  type ScheduleDescription,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  type ScheduleUpdateOptions,
} from "@temporalio/client";
import { isDeepEqual } from "remeda";
import type { FunctionRegistry, RegisteredFunction } from "./define.js";
import type { CronArgs } from "./types.js";

const PREFIX = "cron:";

/** The Schedule of the cron function `functionId`. */
export function scheduleIdOf(functionId: string): string {
  return `${PREFIX}${functionId}`;
}

export type FlowScheduleClient = Pick<ScheduleClient, "create" | "getHandle" | "list">;

export interface ReconcileSummary {
  created: string[];
  updated: string[];
  deleted: string[];
}

function scheduleOf(fn: RegisteredFunction, taskQueue: string): ScheduleUpdateOptions {
  if (fn.cron === null) throw new Error(`${fn.id} has no cron`);
  const args: CronArgs = { functionId: fn.id, schedule: fn.cron.schedule };
  return {
    spec: { cronExpressions: [fn.cron.schedule] },
    action: {
      type: "startWorkflow",
      workflowType: fn.trigger === null ? fn.workflowType : "cronTickWorkflow",
      // The server appends the scheduled time to this id.
      workflowId: scheduleIdOf(fn.id),
      taskQueue,
      args: [args],
    },
    policies: { overlap: ScheduleOverlapPolicy.SKIP },
    state: { paused: fn.cron.paused },
  };
}

function matches(
  current: ScheduleDescription,
  wanted: ScheduleUpdateOptions,
  paused: boolean,
): boolean {
  return (
    current.action.workflowType === wanted.action.workflowType &&
    current.action.taskQueue === wanted.action.taskQueue &&
    isDeepEqual(current.action.args, wanted.action.args) &&
    current.policies.overlap === wanted.policies?.overlap &&
    current.state.paused === paused
  );
}

export async function reconcileSchedules(deps: {
  schedules: FlowScheduleClient;
  taskQueue: string;
  registry: FunctionRegistry;
}): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { created: [], updated: [], deleted: [] };
  const declared = new Set<string>();
  for (const fn of deps.registry.functions) {
    if (fn.cron === null) continue;
    const scheduleId = scheduleIdOf(fn.id);
    declared.add(scheduleId);
    const wanted = scheduleOf(fn, deps.taskQueue);
    const handle = deps.schedules.getHandle(scheduleId);
    const current = await handle.describe().catch((error: unknown) => {
      if (error instanceof ScheduleNotFoundError) return null;
      throw error;
    });
    if (current === null) {
      await deps.schedules.create({ scheduleId, ...wanted });
      summary.created.push(scheduleId);
    } else if (!matches(current, wanted, fn.cron.paused)) {
      await handle.update(() => wanted);
      summary.updated.push(scheduleId);
    }
  }
  // Listing is eventually consistent: a schedule created moments ago may be
  // missed until the next boot, and one already deleted may still be listed.
  for await (const listed of deps.schedules.list()) {
    if (!listed.scheduleId.startsWith(PREFIX) || declared.has(listed.scheduleId)) continue;
    try {
      await deps.schedules.getHandle(listed.scheduleId).delete();
    } catch (error) {
      if (error instanceof ScheduleNotFoundError) continue;
      throw error;
    }
    summary.deleted.push(listed.scheduleId);
  }
  return summary;
}
