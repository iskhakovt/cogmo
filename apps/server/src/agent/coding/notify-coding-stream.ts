/**
 * The `notifyCodingStream` activity: a run's last notice on the task's
 * progress stream, the plan's or the execute's, built from the row so no
 * text crosses history. A failed delivery is logged: the row holds the
 * outcome.
 */

import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import type { TaskStoreDeps } from "./coding-run.js";
import { completionTokens } from "./execute-session.js";
import type { ExecuteStreamHandle, PlanStreamHandle } from "./progress-stream.js";
import type { CodingTaskRow } from "./store/index.js";
import { describeTaskFailure } from "./task-failure.js";

const log = logger.child({ component: "coding.notify-stream" });

export interface NotifyCodingStreamDeps extends TaskStoreDeps {
  planStream(taskId: string): PlanStreamHandle;
  executeStream(taskId: string): ExecuteStreamHandle;
}

/**
 * `failed`: the run recorded the failure. `ended`: the task ended under the
 * run. `handed_off`: the execute run handed the task to verify.
 */
export type NotifyCodingStreamArgs =
  | { taskId: string; phase: "plan"; notice: "failed" | "ended" }
  | { taskId: string; phase: "execute"; notice: "failed" | "ended" | "handed_off" };

export async function notifyCodingStream(
  deps: NotifyCodingStreamDeps,
  args: NotifyCodingStreamArgs,
): Promise<void> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task) throw new Error(`coding task not found: ${args.taskId}`);
  const sent = match(args)
    .returnType<Promise<void>>()
    .with({ phase: "plan" }, () => deps.planStream(args.taskId).fail(ending(task, "planning")))
    .with({ phase: "execute", notice: "handed_off" }, () =>
      deps.executeStream(args.taskId).complete(true, rowTokens(task)),
    )
    .with({ phase: "execute", notice: P.union("failed", "ended") }, () =>
      deps.executeStream(args.taskId).fail(ending(task, "executing")),
    )
    .exhaustive();
  await sent.catch((streamErr: unknown) => {
    log.warn(
      { err: streamErr, taskId: args.taskId, phase: args.phase, notice: args.notice },
      "coding stream notice failed",
    );
  });
}

/** The task's token counts as the row records them, for the completion banner. */
function rowTokens(task: CodingTaskRow): { input: number; output: number } | undefined {
  const usage = task.resourceUsage;
  return completionTokens({
    ...(usage?.tokens_input !== undefined && { inputTokens: usage.tokens_input }),
    ...(usage?.tokens_output !== undefined && { outputTokens: usage.tokens_output }),
  });
}

/** What the row says of the task's end; the notice only tells who ended it. */
function ending(task: CodingTaskRow, during: "planning" | "executing"): string {
  return match(task)
    .with({ status: "failed", failureReason: P.nonNullable }, ({ failureReason, failureDetail }) =>
      describeTaskFailure({ reason: failureReason, detail: failureDetail ?? "" }),
    )
    .with({ status: "cancelled" }, () => `Task cancelled while ${during}.`)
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
