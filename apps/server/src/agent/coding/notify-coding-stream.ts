/**
 * The `notifyCodingStream` activity: the run's last notice on the task's
 * progress stream, built from the row so no text crosses history. A failed
 * delivery is logged: the row holds the outcome.
 */

import { logger } from "../../logger.js";
import type { TaskStoreDeps } from "./coding-run.js";
import type { PlanStreamHandle } from "./progress-stream.js";
import type { CodingTaskRow } from "./store/index.js";
import { describeTaskFailure } from "./task-failure.js";

const log = logger.child({ component: "coding.notify-stream" });

export interface NotifyCodingStreamDeps extends TaskStoreDeps {
  planStream(taskId: string): PlanStreamHandle;
}

export interface NotifyCodingStreamArgs {
  taskId: string;
  phase: "plan";
  /** `failed`: the run recorded the failure. `ended`: the task ended under the run. */
  notice: "failed" | "ended";
}

export async function notifyCodingStream(
  deps: NotifyCodingStreamDeps,
  args: NotifyCodingStreamArgs,
): Promise<void> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task) throw new Error(`coding task not found: ${args.taskId}`);
  await deps
    .planStream(args.taskId)
    .fail(message(task))
    .catch((streamErr: unknown) => {
      log.warn(
        { err: streamErr, taskId: args.taskId, notice: args.notice },
        "coding stream notice failed",
      );
    });
}

/** What the row says of the task's end; the notice only tells who ended it. */
function message(task: CodingTaskRow): string {
  if (task.status === "failed" && task.failureReason !== null) {
    return describeTaskFailure({ reason: task.failureReason, detail: task.failureDetail ?? "" });
  }
  if (task.status === "cancelled") return "Task cancelled while planning.";
  return `The task had already ended (${task.status}).`;
}
