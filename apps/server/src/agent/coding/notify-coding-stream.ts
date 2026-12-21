/**
 * The `notifyCodingStream` activity: the run's last notice on the task's
 * progress stream, built from the row so no text crosses history. A failed
 * delivery is logged: the row holds the outcome.
 */

import { match, P } from "ts-pattern";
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
  return match(task)
    .with({ status: "failed", failureReason: P.nonNullable }, ({ failureReason, failureDetail }) =>
      describeTaskFailure({ reason: failureReason, detail: failureDetail ?? "" }),
    )
    .with({ status: "cancelled" }, () => "Task cancelled while planning.")
    .with(
      { status: "failed" },
      {
        status: P.union(
          "queued",
          "planning",
          "awaiting_approval",
          "executing",
          "pending_verify",
          "verifying",
          "pending_fix",
          "pushed",
          "pr_open",
        ),
      },
      ({ status }) => `The task had already ended (${status}).`,
    )
    .exhaustive();
}
